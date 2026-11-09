-- Migration: attribute each rule read to the level the agent received it at
--
-- Purpose:
--   A read of one standing rule at zm://rules/{id} says the agent wanted the
--   whole text. Whether that read followed a headline, a gate line or a whole
--   delivery is what tells whether the rule delivery judge cut too much. Every
--   build_context row now records what it delivered as rules_delivered
--   ([{id, level}], after output fitting), and every metered row carries the
--   transport session it was made in as metadata.mcp_session_id. This
--   migration attributes each found read to the level at which the SAME
--   transport session last received that rule, so read rates are measured
--   against delivery, not against the judge's decision.
--
--   The attribution, per found read (metadata.tool = 'resource:rule',
--   found = true, the same filter as rule_fetches):
--     - the candidate is the latest earlier build_context row of the same
--       mcp_session_id that carries rules_delivered, within 24 hours; the
--       candidate may lie before the reporting window, across midnight or a
--       month partition;
--     - if that call delivered the rule, the read lands in after_full,
--       after_gate or after_headline by the level it was delivered at;
--     - otherwise the read is unattributed: no session id on the read, no
--       candidate in the window, or a newer call that did not carry the rule
--       (a newer call ends the attribution of an older one).
--   Reads are not deduplicated, so the four buckets add up to rule_fetches.
--
--   The seven measures, all per user per day, in this order everywhere:
--     rules_delivered_full        rules delivered whole (pinned included)
--     rules_delivered_gate        rules delivered as a gate line
--     rules_delivered_headline    rules delivered as a headline
--     rule_fetches_after_full     found reads after a whole delivery
--     rule_fetches_after_gate     found reads after a gate line
--     rule_fetches_after_headline found reads after a headline
--     rule_fetches_unattributed   found reads attributed to no delivery
--
--   Coverage: a user's first row carrying rules_delivered starts their
--   coverage. Every day before it holds null, not 0, in all seven measures:
--   rows before this release hold no delivered levels, so a zero there would
--   look measured. The operator day is null when any counted read that day
--   belongs to a user-day before that user's coverage, or when no user-day is
--   covered; otherwise it is the sum.
--
-- Affected objects:
--   - table public.usage_daily (+7 nullable integer columns, no default)
--   - index usage_events_rules_delivered_idx on public.usage_events (new,
--     partial: the candidate-call and coverage lookups)
--   - function private.rule_delivery_since (new): coverage start per user
--   - function private.rule_fetch_attribution (new): one row per counted read
--     with its bucket
--   - function private.usage_daily_rows (dropped and re-created: its return
--     table gains the seven columns)
--   - function public.usage_daily_rollup (replaced: stores the seven columns)
--   - function public.dashboard_metrics_series (replaced, seven more keys)
--   - function public.instance_metrics_series (replaced, seven more keys)
--   - function public.rule_gate_stats (replaced: per rule, the delivered
--     counts per level and the four read buckets; lists every rule that was
--     judged, delivered or read)
--
-- Special considerations:
--   - The new columns have no default: null means not measured. A day before
--     a user's first recorded delivery stays null, and there is no backfill.
--   - Bodies are copied verbatim from 20261027091000_judge_input_tokens_from_
--     their_key.sql (the per-day definition, keeping the input_tokens
--     correction) and 20261025100000_rule_gate_series.sql (the rest), with
--     every addition marked `-- fetch attribution`.
--   - Building the partial index scans usage_events once and holds back
--     metering inserts for that time. No existing row matches the predicate,
--     so the index starts empty.
--   - private.usage_daily_rows is re-created, so PUBLIC holds execute again
--     and the revoke is restated; it stays callable by its owner only. The two
--     new private helpers are security invoker (their callers are the definer
--     readers, which run as the owner), pin search_path, and are closed to
--     PUBLIC the same way.
--   - The public readers are replaced in place, so their grants stay as they
--     are: the rollup and the operator series service_role only, the
--     dashboard series and the per-rule breakdown authenticated as well.
--   - The last step recomputes the stored days from the earliest coverage
--     start, so a stored day from coverage on carries the seven columns. On a
--     database where no row carries rules_delivered yet it does nothing.

set search_path = public;

-- 1. the rollup table gains the columns ----------------------------------------

alter table public.usage_daily
  add column rules_delivered_full integer,
  add column rules_delivered_gate integer,
  add column rules_delivered_headline integer,
  add column rule_fetches_after_full integer,
  add column rule_fetches_after_gate integer,
  add column rule_fetches_after_headline integer,
  add column rule_fetches_unattributed integer;

comment on column public.usage_daily.rules_delivered_full is
  'Rules delivered whole that day (pinned included). Null: not measured, the '
  'day is before this user''s first recorded delivery.';
comment on column public.usage_daily.rules_delivered_gate is
  'Rules delivered as a gate line that day. Null: not measured.';
comment on column public.usage_daily.rules_delivered_headline is
  'Rules delivered as a headline that day. Null: not measured.';
comment on column public.usage_daily.rule_fetches_after_full is
  'Found reads of one rule after the same session received it whole. Null: '
  'not measured. The four rule_fetches_* buckets add up to rule_fetches.';
comment on column public.usage_daily.rule_fetches_after_gate is
  'Found reads of one rule after the same session received it as a gate '
  'line. Null: not measured.';
comment on column public.usage_daily.rule_fetches_after_headline is
  'Found reads of one rule after the same session received it as a '
  'headline. Null: not measured.';
comment on column public.usage_daily.rule_fetches_unattributed is
  'Found reads attributed to no delivery: no session on the read, no '
  'build_context of the session within 24 hours, or a newer one that did not '
  'carry the rule. Null: not measured.';

-- 2. the lookup index ----------------------------------------------------------

-- The rows that recorded what they delivered, per user and time: the
-- candidate-call lookup walks a session's recent calls, the coverage lookup
-- takes the user's earliest. Its predicate equals the query predicates below.
create index usage_events_rules_delivered_idx
  on public.usage_events (user_id, occurred_at)
  where event_type = 'mcp_tool_call' and metadata ? 'rules_delivered';

-- 3. coverage start ------------------------------------------------------------

-- The first day one of the user's rows recorded what it delivered. A row that
-- delivered no rule with an id ([]) counts: it still says the delivery was
-- recorded. Null when no row of theirs ever did.
create function private.rule_delivery_since(p_usr text)
returns date
language sql
stable
security invoker
set search_path = ''
set timezone = 'UTC'
as $$
  select min(e.occurred_at)::date
  from public.usage_events e
  where e.user_id = p_usr
    and e.event_type = 'mcp_tool_call'
    and e.metadata ? 'rules_delivered';
$$;

comment on function private.rule_delivery_since(text) is
  'The UTC date of the user''s first usage row carrying rules_delivered: the '
  'day from which the rule read attribution is measured. Null when none.';

revoke all on function private.rule_delivery_since(text)
  from public, anon, authenticated;

-- 4. the attribution -----------------------------------------------------------

-- One row per counted read in [p_from, p_to): when it happened, which rule,
-- and the bucket it lands in. The candidate is looked up per read: the latest
-- earlier build_context row of the same transport session that recorded what
-- it delivered, within 24 hours. A read without mcp_session_id compares to
-- null and finds no candidate, so it is unattributed.
create function private.rule_fetch_attribution(
  p_usr text,
  p_from timestamptz,
  p_to timestamptz
)
returns table (
  occurred_at timestamptz,
  rule_id text,
  bucket text
)
language sql
stable
security invoker
set search_path = ''
as $$
  select
    f.occurred_at,
    f.metadata ->> 'rule_id' as rule_id,
    case c.level
      when 'full' then 'after_full'
      when 'gate' then 'after_gate'
      when 'headline' then 'after_headline'
      else 'unattributed'
    end as bucket
  from public.usage_events f
    left join lateral (
      -- The latest EARLIER call of the same transport session that recorded
      -- what it delivered, within 24 hours (it may lie before p_from). Null
      -- level: that call did not deliver this rule, so the read is not
      -- attributed to an older call.
      select (
        select coalesce(r.value ->> 'level', 'full')
        from jsonb_array_elements(b.metadata -> 'rules_delivered') r
        where r.value ->> 'id' = f.metadata ->> 'rule_id'
        limit 1
      ) as level
      from public.usage_events b
      where b.user_id = f.user_id
        and b.event_type = 'mcp_tool_call'
        and b.metadata ? 'rules_delivered'
        and b.metadata ->> 'tool' = 'build_context'
        and b.metadata ->> 'mcp_session_id' = f.metadata ->> 'mcp_session_id'
        and b.occurred_at < f.occurred_at
        and b.occurred_at >= f.occurred_at - interval '24 hours'
      order by b.occurred_at desc, b.id desc
      limit 1
    ) c on true
  where f.user_id = p_usr
    and f.event_type = 'mcp_tool_call'
    and f.metadata ->> 'tool' = 'resource:rule'
    and (f.metadata ->> 'found')::boolean is true
    and f.occurred_at >= p_from
    and f.occurred_at < p_to;
$$;

comment on function private.rule_fetch_attribution(text, timestamptz, timestamptz) is
  'One row per found read of one rule by the user in [p_from, p_to), with '
  'the bucket it is attributed to: after_full, after_gate or after_headline '
  'by the level the same transport session last received the rule at within '
  '24 hours, else unattributed. Content-free: times, rule ids and buckets.';

revoke all on function private.rule_fetch_attribution(text, timestamptz, timestamptz)
  from public, anon, authenticated;

-- 5. the single metric definition ----------------------------------------------

-- Dropped and re-created: the return table changes.
drop function private.usage_daily_rows(text, timestamptz, timestamptz);

create function private.usage_daily_rows(
  p_usr text,
  p_from timestamptz,
  p_to timestamptz
)
returns table (
  day date,
  recall_calls integer,
  captured integer,
  saved_tokens numeric,
  write_tokens numeric,
  briefing_hits integer,
  briefing_total integer,
  judged integer,
  relevant integer,
  used integer,
  -- rule gate
  rule_gate_calls integer,
  rules_chars_baseline integer,
  rules_chars_delivered integer,
  rules_full integer,
  rules_judged integer,
  rule_fetches integer,
  guard_refusals integer,
  judge_latency_ms_sum integer,
  judge_unavailable integer,
  judge_input_tokens integer,
  -- fetch attribution
  rules_delivered_full integer,
  rules_delivered_gate integer,
  rules_delivered_headline integer,
  rule_fetches_after_full integer,
  rule_fetches_after_gate integer,
  rule_fetches_after_headline integer,
  rule_fetches_unattributed integer
)
language sql
stable
security definer
set search_path = ''
set timezone = 'UTC'
as $$
  with recalls as (
    select date_trunc('day', e.occurred_at)::date as day, count(*)::int as n
    from public.usage_events e
    where e.user_id = p_usr
      and e.event_type = 'mcp_tool_call'
      and e.agent_name is distinct from 'zm-web'
      and e.metadata ->> 'tool' in ('recall', 'build_context')
      and e.occurred_at >= p_from
      and e.occurred_at < p_to
    group by 1
  ),
  briefings as (
    select
      date_trunc('day', e.occurred_at)::date as day,
      count(*) filter (where e.metadata ->> 'empty' = 'false')::int as hits,
      count(*)::int as total,
      coalesce(sum(e.quantity), 0) as saved_tokens
    from public.usage_events e
    where e.user_id = p_usr
      and e.event_type = 'session_briefing'
      and e.occurred_at >= p_from
      and e.occurred_at < p_to
    group by 1
  ),
  captures as (
    select
      date_trunc('day', m.created_at)::date as day,
      count(*)::int as n,
      coalesce(sum(ceil(length(m.content) / 4.0)), 0) as write_tokens
    from public.memories m
    where m.owner_id = p_usr
      and m.author_kind = 'agent'
      and m.created_at >= p_from
      and m.created_at < p_to
    group by 1
  ),
  -- rule gate: read calls whose standing rules went through the gate, with
  -- what the gate decided and what the judge cost in time.
  gate as (
    select
      date_trunc('day', e.occurred_at)::date as day,
      count(*)::int as calls,
      coalesce(sum((e.metadata -> 'rule_gate' ->> 'chars_baseline')::int), 0)::int as chars_baseline,
      coalesce(sum((e.metadata -> 'rule_gate' ->> 'chars_delivered')::int), 0)::int as chars_delivered,
      coalesce(sum(j.full_n), 0)::int as rules_full,
      coalesce(sum(j.judged_n), 0)::int as rules_judged,
      coalesce(sum((e.metadata -> 'rule_gate' ->> 'latency_ms')::int), 0)::int as latency_sum,
      count(*) filter (where (e.metadata -> 'rule_gate' ->> 'judge_unavailable')::boolean)::int as unavailable
    from public.usage_events e
      -- The rules this call judged: the unpinned entries of its rules list,
      -- and of those the ones delivered whole. One row per event.
      cross join lateral (
        select
          count(*) as judged_n,
          count(*) filter (where r.value ->> 'level' = 'full') as full_n
        from jsonb_array_elements(e.metadata -> 'rule_gate' -> 'rules') r
        where (r.value ->> 'pinned')::boolean is false
      ) j
    where e.user_id = p_usr
      and e.event_type = 'mcp_tool_call'
      and e.metadata ? 'rule_gate'
      and e.occurred_at >= p_from and e.occurred_at < p_to
    group by 1
  ),
  -- rule gate: reads of one rule's full text. Only a read that found the rule
  -- counts; an unknown id is noise, not a fetch after a headline.
  fetches as (
    select date_trunc('day', e.occurred_at)::date as day, count(*)::int as n
    from public.usage_events e
    where e.user_id = p_usr and e.event_type = 'mcp_tool_call'
      and e.metadata ->> 'tool' = 'resource:rule'
      and (e.metadata ->> 'found')::boolean is true
      and e.occurred_at >= p_from and e.occurred_at < p_to
    group by 1
  ),
  -- rule gate: guard-hook refusals the ingest found in a transcript chunk.
  refusals as (
    select date_trunc('day', e.occurred_at)::date as day,
           coalesce(sum(jsonb_array_length(e.metadata -> 'guard_refusals')), 0)::int as n
    from public.usage_events e
    where e.user_id = p_usr and e.event_type = 'ingest_chunk'
      and e.metadata ? 'guard_refusals'
      and e.occurred_at >= p_from and e.occurred_at < p_to
    group by 1
  ),
  -- rule gate: the judge's input tokens, from their own key. The row's
  -- quantity is input plus output, as on every model call.
  judge_tokens as (
    select date_trunc('day', e.occurred_at)::date as day,
           coalesce(sum((e.metadata ->> 'input_tokens')::int), 0)::int as n
    from public.usage_events e
    where e.user_id = p_usr and e.event_type = 'llm_extraction'
      and e.metadata ->> 'purpose' = 'rule_gate'
      and e.occurred_at >= p_from and e.occurred_at < p_to
    group by 1
  ),
  -- Per-day judge quality over recall_used events. Distinct memories per day
  -- so a repeated verdict on the same fact does not inflate a day's counts.
  quality as (
    select
      date_trunc('day', e.occurred_at)::date as day,
      count(distinct e.metadata ->> 'mem_id') filter (
        where e.metadata ? 'relevant'
      )::int as judged,
      count(distinct e.metadata ->> 'mem_id') filter (
        where (e.metadata ->> 'relevant')::boolean is true
      )::int as relevant,
      count(distinct e.metadata ->> 'mem_id') filter (
        where (e.metadata ->> 'useful')::boolean is true
          and (
            e.metadata ->> 'source' = 'in_band'
            or coalesce((e.metadata ->> 'confidence')::numeric, 0) >= 0.6
          )
      )::int as used
    from public.usage_events e
    where e.user_id = p_usr
      and e.event_type = 'recall_used'
      and e.occurred_at >= p_from
      and e.occurred_at < p_to
    group by 1
  ),
  -- fetch attribution: what each call delivered, counted per level over the
  -- rules_delivered entries (pinned included). An entry without a level was
  -- delivered whole.
  delivered as (
    select date_trunc('day', e.occurred_at)::date as day,
           count(*) filter (where coalesce(r.value ->> 'level', 'full') = 'full')::int as full_n,
           count(*) filter (where r.value ->> 'level' = 'gate')::int as gate_n,
           count(*) filter (where r.value ->> 'level' = 'headline')::int as headline_n
    from public.usage_events e
      cross join lateral jsonb_array_elements(e.metadata -> 'rules_delivered') r
    where e.user_id = p_usr and e.event_type = 'mcp_tool_call'
      and e.metadata ? 'rules_delivered'
      and e.occurred_at >= p_from and e.occurred_at < p_to
    group by 1
  ),
  -- fetch attribution: the found reads, each attributed to the level the
  -- same session last received the rule at (the candidate may lie before
  -- p_from), counted per day and bucket.
  attributed as (
    select date_trunc('day', a.occurred_at)::date as day,
           count(*) filter (where a.bucket = 'after_full')::int as after_full,
           count(*) filter (where a.bucket = 'after_gate')::int as after_gate,
           count(*) filter (where a.bucket = 'after_headline')::int as after_headline,
           count(*) filter (where a.bucket = 'unattributed')::int as unattributed
    from private.rule_fetch_attribution(p_usr, p_from, p_to) a
    group by 1
  ),
  -- fetch attribution: the day the measures start for this user; null when
  -- no row of theirs ever recorded what it delivered.
  coverage as (
    select private.rule_delivery_since(p_usr) as since
  ),
  -- Union of the days any source saw: a day is present if ANY measure has
  -- something to say about it.
  days as (
    select day from recalls
    union select day from briefings
    union select day from captures
    union select day from quality
    -- rule gate
    union select day from gate
    union select day from fetches
    union select day from refusals
    union select day from judge_tokens
    -- fetch attribution
    union select day from delivered
  )
  select
    d.day,
    coalesce(r.n, 0)::int,
    coalesce(c.n, 0)::int,
    coalesce(b.saved_tokens, 0),
    coalesce(c.write_tokens, 0),
    coalesce(b.hits, 0)::int,
    coalesce(b.total, 0)::int,
    coalesce(q.judged, 0)::int,
    coalesce(q.relevant, 0)::int,
    coalesce(q.used, 0)::int,
    -- rule gate
    coalesce(g.calls, 0) as rule_gate_calls,
    coalesce(g.chars_baseline, 0) as rules_chars_baseline,
    coalesce(g.chars_delivered, 0) as rules_chars_delivered,
    coalesce(g.rules_full, 0) as rules_full,
    coalesce(g.rules_judged, 0) as rules_judged,
    coalesce(f.n, 0) as rule_fetches,
    coalesce(rf.n, 0) as guard_refusals,
    coalesce(g.latency_sum, 0) as judge_latency_ms_sum,
    coalesce(g.unavailable, 0) as judge_unavailable,
    coalesce(jt.n, 0) as judge_input_tokens,
    -- fetch attribution: null before coverage, or when never covered.
    case when cv.since <= d.day then coalesce(dl.full_n, 0) end as rules_delivered_full,
    case when cv.since <= d.day then coalesce(dl.gate_n, 0) end as rules_delivered_gate,
    case when cv.since <= d.day then coalesce(dl.headline_n, 0) end as rules_delivered_headline,
    case when cv.since <= d.day then coalesce(a.after_full, 0) end as rule_fetches_after_full,
    case when cv.since <= d.day then coalesce(a.after_gate, 0) end as rule_fetches_after_gate,
    case when cv.since <= d.day then coalesce(a.after_headline, 0) end as rule_fetches_after_headline,
    case when cv.since <= d.day then coalesce(a.unattributed, 0) end as rule_fetches_unattributed
  from days d
    cross join coverage cv
    left join recalls r on r.day = d.day
    left join briefings b on b.day = d.day
    left join captures c on c.day = d.day
    left join quality q on q.day = d.day
    -- rule gate
    left join gate g on g.day = d.day
    left join fetches f on f.day = d.day
    left join refusals rf on rf.day = d.day
    left join judge_tokens jt on jt.day = d.day
    -- fetch attribution
    left join delivered dl on dl.day = d.day
    left join attributed a on a.day = d.day;
$$;

comment on function private.usage_daily_rows(text, timestamptz, timestamptz) is
  'THE per-day definition of the value metrics for one user. Both '
  'dashboard_metrics_series (live tail) and usage_daily_rollup (stored days) '
  'read it, so a metric cannot mean two different things. The seven rule '
  'read attribution columns are null on a day before the user''s first '
  'recorded delivery: not measured, as opposed to zero.';

-- Re-created, so PUBLIC holds execute again; only the definer callers need it.
revoke all on function private.usage_daily_rows(text, timestamptz, timestamptz)
  from public, anon, authenticated;

-- 6. the writer ----------------------------------------------------------------

create or replace function public.usage_daily_rollup(
  p_days integer default 7
)
returns integer
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_days integer := greatest(coalesce(p_days, 7), 1);
  v_from timestamptz := date_trunc('day', timezone('utc', now()))
    - make_interval(days => v_days - 1);
  -- The current day is deliberately included and simply rewritten on the next
  -- run: a partial today is more useful than a missing one, and the trailing
  -- recompute settles it.
  v_to timestamptz := date_trunc('day', timezone('utc', now()))
    + interval '1 day';
  v_written integer := 0;
begin
  with touched as (
    -- Only users who actually did something in the window. A dormant account
    -- costs nothing to skip and would otherwise be recomputed forever.
    select distinct e.user_id
    from public.usage_events e
    where e.user_id is not null
      and e.occurred_at >= v_from
      and e.occurred_at < v_to
    union
    select distinct m.owner_id
    from public.memories m
    where m.owner_id is not null
      and m.created_at >= v_from
      and m.created_at < v_to
  ),
  -- Every day of the window for every touched user, including the quiet ones.
  -- Storing explicit zeros is what makes absence meaningful: the reader below
  -- treats any day at or under the watermark as settled, so a missing row
  -- would be read as zero rather than as "not covered" — and a day whose
  -- events landed late would silently report nothing instead of its real
  -- count. Bounded by active users x window, which is small by construction.
  -- The definition runs ONCE per touched user, not once per user-day.
  measured as (
    select t.user_id, r.*
    from touched t
      cross join lateral private.usage_daily_rows(t.user_id, v_from, v_to) r
  ),
  -- fetch attribution: each touched user's coverage start, looked up once
  -- per user. A quiet covered day stores 0, an uncovered one stores null.
  coverage as (
    select t.user_id, private.rule_delivery_since(t.user_id) as since
    from touched t
  ),
  computed as (
    select
      t.user_id,
      d.day::date as day,
      coalesce(m.recall_calls, 0) as recall_calls,
      coalesce(m.captured, 0) as captured,
      coalesce(m.saved_tokens, 0) as saved_tokens,
      coalesce(m.write_tokens, 0) as write_tokens,
      coalesce(m.briefing_hits, 0) as briefing_hits,
      coalesce(m.briefing_total, 0) as briefing_total,
      coalesce(m.judged, 0) as judged,
      coalesce(m.relevant, 0) as relevant,
      coalesce(m.used, 0) as used,
      -- rule gate
      coalesce(m.rule_gate_calls, 0) as rule_gate_calls,
      coalesce(m.rules_chars_baseline, 0) as rules_chars_baseline,
      coalesce(m.rules_chars_delivered, 0) as rules_chars_delivered,
      coalesce(m.rules_full, 0) as rules_full,
      coalesce(m.rules_judged, 0) as rules_judged,
      coalesce(m.rule_fetches, 0) as rule_fetches,
      coalesce(m.guard_refusals, 0) as guard_refusals,
      coalesce(m.judge_latency_ms_sum, 0) as judge_latency_ms_sum,
      coalesce(m.judge_unavailable, 0) as judge_unavailable,
      coalesce(m.judge_input_tokens, 0) as judge_input_tokens,
      -- fetch attribution
      case when cv.since <= d.day::date then coalesce(m.rules_delivered_full, 0) end as rules_delivered_full,
      case when cv.since <= d.day::date then coalesce(m.rules_delivered_gate, 0) end as rules_delivered_gate,
      case when cv.since <= d.day::date then coalesce(m.rules_delivered_headline, 0) end as rules_delivered_headline,
      case when cv.since <= d.day::date then coalesce(m.rule_fetches_after_full, 0) end as rule_fetches_after_full,
      case when cv.since <= d.day::date then coalesce(m.rule_fetches_after_gate, 0) end as rule_fetches_after_gate,
      case when cv.since <= d.day::date then coalesce(m.rule_fetches_after_headline, 0) end as rule_fetches_after_headline,
      case when cv.since <= d.day::date then coalesce(m.rule_fetches_unattributed, 0) end as rule_fetches_unattributed
    from touched t
      cross join generate_series(v_from, v_to - interval '1 day', interval '1 day')
        as d(day)
      left join measured m
        on m.user_id = t.user_id and m.day = d.day::date
      -- fetch attribution
      left join coverage cv
        on cv.user_id = t.user_id
  ),
  upserted as (
    insert into public.usage_daily (
      day, user_id, recall_calls, captured, saved_tokens, write_tokens,
      briefing_hits, briefing_total, judged, relevant, used,
      -- rule gate
      rule_gate_calls, rules_chars_baseline, rules_chars_delivered,
      rules_full, rules_judged, rule_fetches, guard_refusals,
      judge_latency_ms_sum, judge_unavailable, judge_input_tokens,
      -- fetch attribution
      rules_delivered_full, rules_delivered_gate, rules_delivered_headline,
      rule_fetches_after_full, rule_fetches_after_gate,
      rule_fetches_after_headline, rule_fetches_unattributed,
      rolled_up_at
    )
    select
      c.day, c.user_id, c.recall_calls, c.captured, c.saved_tokens,
      c.write_tokens, c.briefing_hits, c.briefing_total, c.judged,
      c.relevant, c.used,
      -- rule gate
      c.rule_gate_calls, c.rules_chars_baseline, c.rules_chars_delivered,
      c.rules_full, c.rules_judged, c.rule_fetches, c.guard_refusals,
      c.judge_latency_ms_sum, c.judge_unavailable, c.judge_input_tokens,
      -- fetch attribution
      c.rules_delivered_full, c.rules_delivered_gate, c.rules_delivered_headline,
      c.rule_fetches_after_full, c.rule_fetches_after_gate,
      c.rule_fetches_after_headline, c.rule_fetches_unattributed,
      timezone('utc', now())
    from computed c
    on conflict (day, user_id) do update set
      recall_calls = excluded.recall_calls,
      captured = excluded.captured,
      saved_tokens = excluded.saved_tokens,
      write_tokens = excluded.write_tokens,
      briefing_hits = excluded.briefing_hits,
      briefing_total = excluded.briefing_total,
      judged = excluded.judged,
      relevant = excluded.relevant,
      used = excluded.used,
      -- rule gate
      rule_gate_calls = excluded.rule_gate_calls,
      rules_chars_baseline = excluded.rules_chars_baseline,
      rules_chars_delivered = excluded.rules_chars_delivered,
      rules_full = excluded.rules_full,
      rules_judged = excluded.rules_judged,
      rule_fetches = excluded.rule_fetches,
      guard_refusals = excluded.guard_refusals,
      judge_latency_ms_sum = excluded.judge_latency_ms_sum,
      judge_unavailable = excluded.judge_unavailable,
      judge_input_tokens = excluded.judge_input_tokens,
      -- fetch attribution
      rules_delivered_full = excluded.rules_delivered_full,
      rules_delivered_gate = excluded.rules_delivered_gate,
      rules_delivered_headline = excluded.rules_delivered_headline,
      rule_fetches_after_full = excluded.rule_fetches_after_full,
      rule_fetches_after_gate = excluded.rule_fetches_after_gate,
      rule_fetches_after_headline = excluded.rule_fetches_after_headline,
      rule_fetches_unattributed = excluded.rule_fetches_unattributed,
      rolled_up_at = excluded.rolled_up_at
    returning 1
  )
  select count(*)::int into v_written from upserted;

  return v_written;
end;
$$;

-- 7. the reader ----------------------------------------------------------------

create or replace function public.dashboard_metrics_series(p_days integer default 30)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_usr text := private.current_user_entity_id();
  v_days integer := greatest(coalesce(p_days, 30), 1);
  v_from timestamptz := date_trunc('day', now())
    - make_interval(days => v_days - 1);
  v_watermark date;
  -- fetch attribution: the caller's coverage start. A day with nothing
  -- stored and nothing live is 0 from it on, and null before it.
  v_since date := private.rule_delivery_since(v_usr);
begin
  if v_usr is null then
    return '[]'::jsonb;
  end if;

  select max(day) into v_watermark
  from public.usage_daily
  where user_id = v_usr;

  return (
    with days as (
      select generate_series(
        v_from,
        date_trunc('day', now()),
        interval '1 day'
      )::date as day
    ),
    rolled as (
      select *
      from public.usage_daily u
      where u.user_id = v_usr
        and u.day >= v_from::date
        and v_watermark is not null
        and u.day <= v_watermark
    ),
    live as (
      select *
      from private.usage_daily_rows(
        v_usr,
        -- Start where the rollup stops. With no rollup at all this is just
        -- v_from, i.e. the whole window computed exactly as before.
        greatest(
          v_from,
          case
            when v_watermark is null then v_from
            else (v_watermark + 1)::timestamptz
          end
        ),
        date_trunc('day', now()) + interval '1 day'
      )
    )
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'date', to_char(d.day, 'YYYY-MM-DD'),
          'recall_calls', coalesce(r.recall_calls, l.recall_calls, 0),
          'captured', coalesce(r.captured, l.captured, 0),
          'saved_tokens', coalesce(r.saved_tokens, l.saved_tokens, 0),
          'write_tokens', coalesce(r.write_tokens, l.write_tokens, 0),
          'briefing_hits', coalesce(r.briefing_hits, l.briefing_hits, 0),
          'briefing_total', coalesce(r.briefing_total, l.briefing_total, 0),
          'judged', coalesce(r.judged, l.judged, 0),
          'relevant', coalesce(r.relevant, l.relevant, 0),
          'used', coalesce(r.used, l.used, 0),
          -- rule gate
          'rule_gate_calls', coalesce(r.rule_gate_calls, l.rule_gate_calls, 0),
          'rules_chars_baseline', coalesce(r.rules_chars_baseline, l.rules_chars_baseline, 0),
          'rules_chars_delivered', coalesce(r.rules_chars_delivered, l.rules_chars_delivered, 0),
          'rules_full', coalesce(r.rules_full, l.rules_full, 0),
          'rules_judged', coalesce(r.rules_judged, l.rules_judged, 0),
          'rule_fetches', coalesce(r.rule_fetches, l.rule_fetches, 0),
          'guard_refusals', coalesce(r.guard_refusals, l.guard_refusals, 0),
          'judge_latency_ms_sum', coalesce(r.judge_latency_ms_sum, l.judge_latency_ms_sum, 0),
          'judge_unavailable', coalesce(r.judge_unavailable, l.judge_unavailable, 0),
          'judge_input_tokens', coalesce(r.judge_input_tokens, l.judge_input_tokens, 0),
          -- fetch attribution: never a bare 0, so a day before coverage
          -- stays null. The 0 is for a day with no row at all; a stored row
          -- is a snapshot and keeps its nulls (the measure was not taken when
          -- the rollup wrote it) until the next rollup rewrites the day, as
          -- the operator series reads it. A 0 there would make the four
          -- buckets fall short of the day's reads.
          'rules_delivered_full', coalesce(r.rules_delivered_full, l.rules_delivered_full, case when r.day is null and v_since <= d.day then 0 end),
          'rules_delivered_gate', coalesce(r.rules_delivered_gate, l.rules_delivered_gate, case when r.day is null and v_since <= d.day then 0 end),
          'rules_delivered_headline', coalesce(r.rules_delivered_headline, l.rules_delivered_headline, case when r.day is null and v_since <= d.day then 0 end),
          'rule_fetches_after_full', coalesce(r.rule_fetches_after_full, l.rule_fetches_after_full, case when r.day is null and v_since <= d.day then 0 end),
          'rule_fetches_after_gate', coalesce(r.rule_fetches_after_gate, l.rule_fetches_after_gate, case when r.day is null and v_since <= d.day then 0 end),
          'rule_fetches_after_headline', coalesce(r.rule_fetches_after_headline, l.rule_fetches_after_headline, case when r.day is null and v_since <= d.day then 0 end),
          'rule_fetches_unattributed', coalesce(r.rule_fetches_unattributed, l.rule_fetches_unattributed, case when r.day is null and v_since <= d.day then 0 end)
        )
        order by d.day
      ),
      '[]'::jsonb
    )
    from days d
      left join rolled r on r.day = d.day
      left join live l on l.day = d.day
  );
end;
$$;

-- 8. the operator series -------------------------------------------------------

-- The same measures summed across every user, read from the rollup like the
-- rest of the operator series. Grants and comment are kept by the replace.
create or replace function public.instance_metrics_series(p_days integer default 30)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_days integer := greatest(coalesce(p_days, 30), 1);
  v_from date := (date_trunc('day', now()) - make_interval(days => v_days - 1))::date;
  v_result jsonb;
begin
  with days as (
    select generate_series(v_from, date_trunc('day', now())::date, interval '1 day')::date as day
  ),
  rolled as (
    select
      u.day,
      sum(u.recall_calls)::int as recall_calls,
      sum(u.captured)::int as captured,
      sum(u.saved_tokens) as saved_tokens,
      sum(u.write_tokens) as write_tokens,
      sum(u.briefing_hits)::int as briefing_hits,
      sum(u.briefing_total)::int as briefing_total,
      sum(u.judged)::int as judged,
      sum(u.relevant)::int as relevant,
      sum(u.used)::int as used,
      -- rule gate
      sum(u.rule_gate_calls)::int as rule_gate_calls,
      sum(u.rules_chars_baseline)::int as rules_chars_baseline,
      sum(u.rules_chars_delivered)::int as rules_chars_delivered,
      sum(u.rules_full)::int as rules_full,
      sum(u.rules_judged)::int as rules_judged,
      sum(u.rule_fetches)::int as rule_fetches,
      sum(u.guard_refusals)::int as guard_refusals,
      sum(u.judge_latency_ms_sum)::int as judge_latency_ms_sum,
      sum(u.judge_unavailable)::int as judge_unavailable,
      sum(u.judge_input_tokens)::int as judge_input_tokens,
      -- fetch attribution: null when any counted read that day belongs to a
      -- user-day before that user's coverage (a sum over mixed coverage would
      -- look measured while covering part of the population); a sum over no
      -- covered user-day is null too.
      case when bool_or(u.rule_fetches > 0 and u.rule_fetches_unattributed is null) then null
           else sum(u.rules_delivered_full)::int end as rules_delivered_full,
      case when bool_or(u.rule_fetches > 0 and u.rule_fetches_unattributed is null) then null
           else sum(u.rules_delivered_gate)::int end as rules_delivered_gate,
      case when bool_or(u.rule_fetches > 0 and u.rule_fetches_unattributed is null) then null
           else sum(u.rules_delivered_headline)::int end as rules_delivered_headline,
      case when bool_or(u.rule_fetches > 0 and u.rule_fetches_unattributed is null) then null
           else sum(u.rule_fetches_after_full)::int end as rule_fetches_after_full,
      case when bool_or(u.rule_fetches > 0 and u.rule_fetches_unattributed is null) then null
           else sum(u.rule_fetches_after_gate)::int end as rule_fetches_after_gate,
      case when bool_or(u.rule_fetches > 0 and u.rule_fetches_unattributed is null) then null
           else sum(u.rule_fetches_after_headline)::int end as rule_fetches_after_headline,
      case when bool_or(u.rule_fetches > 0 and u.rule_fetches_unattributed is null) then null
           else sum(u.rule_fetches_unattributed)::int end as rule_fetches_unattributed,
      count(*) filter (
        where u.recall_calls > 0 or u.captured > 0 or u.briefing_total > 0
          or u.judged > 0
      )::int as users_active
    from public.usage_daily u
    where u.day >= v_from
    group by u.day
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'date', to_char(d.day, 'YYYY-MM-DD'),
        'recall_calls', coalesce(r.recall_calls, 0),
        'captured', coalesce(r.captured, 0),
        'saved_tokens', coalesce(r.saved_tokens, 0),
        'write_tokens', coalesce(r.write_tokens, 0),
        'briefing_hits', coalesce(r.briefing_hits, 0),
        'briefing_total', coalesce(r.briefing_total, 0),
        'judged', coalesce(r.judged, 0),
        'relevant', coalesce(r.relevant, 0),
        'used', coalesce(r.used, 0),
        -- rule gate
        'rule_gate_calls', coalesce(r.rule_gate_calls, 0),
        'rules_chars_baseline', coalesce(r.rules_chars_baseline, 0),
        'rules_chars_delivered', coalesce(r.rules_chars_delivered, 0),
        'rules_full', coalesce(r.rules_full, 0),
        'rules_judged', coalesce(r.rules_judged, 0),
        'rule_fetches', coalesce(r.rule_fetches, 0),
        'guard_refusals', coalesce(r.guard_refusals, 0),
        'judge_latency_ms_sum', coalesce(r.judge_latency_ms_sum, 0),
        'judge_unavailable', coalesce(r.judge_unavailable, 0),
        'judge_input_tokens', coalesce(r.judge_input_tokens, 0),
        -- fetch attribution: emitted as computed, null included.
        'rules_delivered_full', r.rules_delivered_full,
        'rules_delivered_gate', r.rules_delivered_gate,
        'rules_delivered_headline', r.rules_delivered_headline,
        'rule_fetches_after_full', r.rule_fetches_after_full,
        'rule_fetches_after_gate', r.rule_fetches_after_gate,
        'rule_fetches_after_headline', r.rule_fetches_after_headline,
        'rule_fetches_unattributed', r.rule_fetches_unattributed,
        'users_active', coalesce(r.users_active, 0)
      )
      order by d.day
    ),
    '[]'::jsonb
  )
  into v_result
  from days d
    left join rolled r on r.day = d.day;

  return v_result;
end;
$$;

-- 9. the per-rule breakdown ----------------------------------------------------

-- How each standing rule fared at the gate over the window, for the calling
-- user, over unpinned entries only, as in the series: how often it was
-- judged, at which level it went out, the mean probability the judge gave
-- it, and how often its full text was read back (found reads only). Plus,
-- per rule, what the sessions actually received at each level (pinned
-- included) and the found reads attributed to the level the session last
-- received the rule at, or to no delivery. Every rule that was judged,
-- delivered or read is listed; a rule never judged has zero calls and no
-- mean probability. Plus the guard refusals by guard. Content-free: rule
-- ids, counts and a probability; never a rule's text.
create or replace function public.rule_gate_stats(p_days integer default 30)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with me as (select private.current_user_entity_id() as usr),
  calls as (
    select e.occurred_at, r.value as rule
    from public.usage_events e, me, jsonb_array_elements(e.metadata -> 'rule_gate' -> 'rules') r
    where e.user_id = me.usr and e.event_type = 'mcp_tool_call' and e.metadata ? 'rule_gate'
      and (r.value ->> 'pinned')::boolean is false
      and e.occurred_at >= now() - make_interval(days => greatest(coalesce(p_days, 30), 1))
  ),
  per_rule as (
    select rule ->> 'id' as rule_id,
           count(*)::int as calls,
           count(*) filter (where rule ->> 'level' = 'full')::int as full,
           count(*) filter (where rule ->> 'level' = 'gate')::int as gate,
           count(*) filter (where rule ->> 'level' = 'headline')::int as headline,
           avg((rule ->> 'p')::numeric) as mean_p
    from calls group by 1
  ),
  -- fetch attribution: what the sessions received, per rule and level, over
  -- the rules_delivered entries in the window (pinned included).
  delivered as (
    select r.value ->> 'id' as rule_id,
           count(*) filter (where coalesce(r.value ->> 'level', 'full') = 'full')::int as full,
           count(*) filter (where r.value ->> 'level' = 'gate')::int as gate,
           count(*) filter (where r.value ->> 'level' = 'headline')::int as headline
    from public.usage_events e, me, jsonb_array_elements(e.metadata -> 'rules_delivered') r
    where e.user_id = me.usr and e.event_type = 'mcp_tool_call' and e.metadata ? 'rules_delivered'
      and e.occurred_at >= now() - make_interval(days => greatest(coalesce(p_days, 30), 1))
    group by 1
  ),
  -- fetch attribution: the found reads in the window, per rule: the total and
  -- the four buckets. A read before the user's first recorded delivery has no
  -- candidate and is unattributed.
  fetched as (
    select a.rule_id,
           count(*)::int as n,
           count(*) filter (where a.bucket = 'after_full')::int as after_full,
           count(*) filter (where a.bucket = 'after_gate')::int as after_gate,
           count(*) filter (where a.bucket = 'after_headline')::int as after_headline,
           count(*) filter (where a.bucket = 'unattributed')::int as unattributed
    from me, private.rule_fetch_attribution(
      me.usr,
      now() - make_interval(days => greatest(coalesce(p_days, 30), 1)),
      'infinity'
    ) a
    group by 1
  ),
  -- fetch attribution: every rule that was judged, delivered or read.
  ids as (
    select rule_id from per_rule
    union select rule_id from delivered
    union select rule_id from fetched
  ),
  refusals as (
    select g.value as guard, count(*)::int as n
    from public.usage_events e, me, jsonb_array_elements_text(e.metadata -> 'guard_refusals') g
    where e.user_id = me.usr and e.event_type = 'ingest_chunk' and e.metadata ? 'guard_refusals'
      and e.occurred_at >= now() - make_interval(days => greatest(coalesce(p_days, 30), 1))
    group by 1
  )
  select jsonb_build_object(
    'rules', coalesce((select jsonb_agg(jsonb_build_object(
               'rule_id', i.rule_id,
               'calls', coalesce(p.calls, 0), 'full', coalesce(p.full, 0),
               'gate', coalesce(p.gate, 0), 'headline', coalesce(p.headline, 0),
               'mean_p', round(p.mean_p, 3), 'fetches', coalesce(f.n, 0),
               -- fetch attribution
               'delivered_full', coalesce(dl.full, 0),
               'delivered_gate', coalesce(dl.gate, 0),
               'delivered_headline', coalesce(dl.headline, 0),
               'fetches_after_full', coalesce(f.after_full, 0),
               'fetches_after_gate', coalesce(f.after_gate, 0),
               'fetches_after_headline', coalesce(f.after_headline, 0),
               'fetches_unattributed', coalesce(f.unattributed, 0))
               order by coalesce(p.calls, 0) desc, i.rule_id)
             from ids i
               left join per_rule p on p.rule_id = i.rule_id
               left join delivered dl on dl.rule_id = i.rule_id
               left join fetched f on f.rule_id = i.rule_id), '[]'::jsonb),
    'refusals', coalesce((select jsonb_agg(jsonb_build_object('guard', guard, 'count', n) order by n desc, guard) from refusals), '[]'::jsonb)
  );
$$;

comment on function public.rule_gate_stats(integer) is
  'Per-rule rule-gate breakdown for the calling user over the last p_days: '
  'calls, level counts and mean judge probability over unpinned entries of '
  'the gate''s rules list; found full-text reads per rule; what the sessions '
  'received per level (delivered_full, delivered_gate, delivered_headline, '
  'pinned included); and the reads attributed to the level the session last '
  'received the rule at (fetches_after_full, fetches_after_gate, '
  'fetches_after_headline) or to no delivery (fetches_unattributed). Lists '
  'every rule judged, delivered or read. Plus guard refusals per guard. '
  'Content-free.';

-- Replaced in place, so the grants hold; restated so the posture is legible.
revoke all on function public.rule_gate_stats(integer) from anon, public;
grant execute on function public.rule_gate_stats(integer) to authenticated, service_role;

-- 10. recompute the stored days from the earliest coverage start -----------------

-- Every stored day from the first recorded delivery on is rewritten with the
-- seven columns, so a stored day and a live day never disagree on coverage.
-- On a database where no row carries rules_delivered yet this does nothing.
do $$
declare
  v_since date;
begin
  select timezone('utc', min(e.occurred_at))::date into v_since
  from public.usage_events e
  where e.event_type = 'mcp_tool_call'
    and e.metadata ? 'rules_delivered';
  if v_since is not null then
    perform public.usage_daily_rollup((timezone('utc', now())::date - v_since) + 1);
  end if;
end;
$$;
