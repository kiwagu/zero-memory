-- Migration: retention for the raw usage ledger and the audit log
--
-- Purpose:
--   usage_events and audit_log are append-only and, until now, grew without
--   bound: every tool call, briefing and command adds a row and nothing ever
--   removed one. On a hosted database with a size quota that growth is what
--   eventually stops writes. Every reader of the raw ledger looks back a
--   bounded window (the dashboard's periods, the hygiene detectors, the
--   budget periods), and every long-range number already lives in the daily
--   rollup (usage_daily), which this migration does not touch. So rows past a
--   horizon can go; the daily upkeep calls the two prune functions below with
--   the horizon the server owns.
--
-- Affected objects:
--   - function public.usage_events_drop_expired_partitions (new): drops the
--     monthly partitions of usage_events whose month ended before the horizon,
--     and deletes rows older than it from the default partition
--   - function public.audit_log_prune (new): deletes audit rows older than the
--     horizon
--   - function public.dashboard_lifetime (new): the signed-in user's lifetime
--     counters, read from the rollup plus the not-yet-rolled tail, so they
--     keep counting days whose raw events are gone
--   - index public.entities_name_embedding_hnsw_idx (dropped)
--
-- Special considerations:
--   - DESTRUCTIVE by design: the prune functions delete data. They are
--     callable by the service role only; the horizon is the caller's argument
--     and must be at least one day.
--   - Dropping a partition removes its rows and frees its storage at once;
--     deleted audit rows free nothing until the table is rewritten (VACUUM
--     FULL), but their space is reused by new rows, so the table stops
--     growing.
--   - A partition is dropped only when its whole month lies before the
--     horizon, so the ledger always holds at least the horizon and at most
--     about a month more.

-- 1. usage_events: drop expired monthly partitions ------------------------------

create or replace function public.usage_events_drop_expired_partitions(
  p_keep_days integer
)
returns integer
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_cutoff timestamptz;
  v_partition record;
  v_dropped integer := 0;
begin
  if p_keep_days is null or p_keep_days < 1 then
    raise exception
      'usage_events_drop_expired_partitions: p_keep_days must be at least 1, got %',
      p_keep_days;
  end if;

  v_cutoff := now() - make_interval(days => p_keep_days);

  -- The monthly partitions follow the naming usage_events_ensure_partitions
  -- gives them (usage_events_YYYY_MM), so the month is read from the name.
  -- Anything else attached to the parent, the default partition included, is
  -- left alone here.
  for v_partition in
    select
      c.relname as name,
      to_date(substring(c.relname from '^usage_events_(\d{4}_\d{2})$'), 'YYYY_MM')
        as month
    from pg_catalog.pg_inherits i
    join pg_catalog.pg_class c on c.oid = i.inhrelid
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where i.inhparent = 'public.usage_events'::regclass
      and n.nspname = 'partitions'
      and c.relname ~ '^usage_events_\d{4}_\d{2}$'
    order by 2
  loop
    -- The month ends at the start of the next one; only a month that ended
    -- at or before the cutoff holds nothing the horizon still covers.
    if (v_partition.month + interval '1 month') <= v_cutoff then
      -- DESTRUCTIVE: drops the partition and every row in it.
      execute format('drop table partitions.%I', v_partition.name);
      v_dropped := v_dropped + 1;
    end if;
  end loop;

  -- Rows in the default partition belong to months that had no partition when
  -- they were written; age them out by the same horizon, row by row.
  delete from partitions.usage_events_default
  where occurred_at < v_cutoff;

  return v_dropped;
end;
$$;

comment on function public.usage_events_drop_expired_partitions(integer) is
  'Drops the monthly partitions of usage_events whose month ended at least '
  'p_keep_days ago, and deletes rows older than that from the default '
  'partition. Returns the number of partitions dropped. Service role only; '
  'the daily upkeep calls it. Long-range numbers live in usage_daily, which '
  'this never touches.';

revoke all on function public.usage_events_drop_expired_partitions(integer)
  from public, anon, authenticated;
grant execute on function public.usage_events_drop_expired_partitions(integer)
  to service_role;

-- 2. audit_log: delete rows past the horizon ------------------------------------

create or replace function public.audit_log_prune(p_keep_days integer)
returns integer
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_deleted integer;
begin
  if p_keep_days is null or p_keep_days < 1 then
    raise exception
      'audit_log_prune: p_keep_days must be at least 1, got %', p_keep_days;
  end if;

  -- DESTRUCTIVE: deletes audit rows older than the horizon. The
  -- occurred_at index serves the range.
  delete from public.audit_log
  where occurred_at < now() - make_interval(days => p_keep_days);
  get diagnostics v_deleted = row_count;

  return v_deleted;
end;
$$;

comment on function public.audit_log_prune(integer) is
  'Deletes audit_log rows older than p_keep_days and returns how many. '
  'Service role only; the daily upkeep calls it.';

revoke all on function public.audit_log_prune(integer)
  from public, anon, authenticated;
grant execute on function public.audit_log_prune(integer) to service_role;

-- 3. dashboard_lifetime: lifetime counters from the rollup ------------------------

-- The dashboard's lifetime strip used to ask dashboard_metrics for an
-- effectively unbounded window, which reads the raw ledger. Once raw rows age
-- out, that undercounts. This reads the same two sources the daily series
-- does: the stored rollup days, then the tail after the user's last stored
-- day, computed from the raw ledger (always within the horizon).
create or replace function public.dashboard_lifetime()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_usr text := private.current_user_entity_id();
  v_watermark date;
  v_rolled bigint;
  v_tail bigint;
begin
  if v_usr is null then
    return null;
  end if;

  select max(day), coalesce(sum(recall_calls), 0)
    into v_watermark, v_rolled
  from public.usage_daily
  where user_id = v_usr;

  select coalesce(sum(t.recall_calls), 0)
    into v_tail
  from private.usage_daily_rows(
    v_usr,
    case
      when v_watermark is null then '-infinity'::timestamptz
      else (v_watermark + 1)::timestamptz
    end,
    date_trunc('day', now()) + interval '1 day'
  ) t;

  return jsonb_build_object('recall_calls', v_rolled + v_tail);
end;
$$;

comment on function public.dashboard_lifetime() is
  'The signed-in user''s lifetime counters (recall_calls): the stored daily '
  'rollup plus the tail after its last day, computed live. Unlike a raw-ledger '
  'aggregate it keeps counting days whose raw events have aged out.';

revoke all on function public.dashboard_lifetime() from public, anon;
grant execute on function public.dashboard_lifetime() to authenticated;

-- 4. entities: drop the name-embedding vector index ------------------------------

-- DESTRUCTIVE (index only, no data): every query over entities.name_embedding
-- filters by scope and by a similarity threshold
-- (1 - (name_embedding <=> query) > threshold), a form an HNSW index cannot
-- serve, so the planner never used it while it took more space than the
-- table's rows. The scope index serves those queries.
drop index if exists public.entities_name_embedding_hnsw_idx;
