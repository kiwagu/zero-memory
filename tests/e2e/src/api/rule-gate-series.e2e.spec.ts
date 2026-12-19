/**
 * The rule gate's numbers, end to end through the SQL that reads them.
 *
 * The gate writes its decisions into usage-event metadata under string keys,
 * and the daily series reads them back by the same keys. Nothing else ties the
 * two together: a renamed key or a wrong path would quietly read zero. So this
 * spec seeds the event shapes the server writes for one throwaway user and
 * pins the exact numbers on every reader — the per-user series computed live
 * and served from the rollup, the operator series, and the per-rule breakdown.
 * Nothing it rolls up outlives it: see {@link rolledInRollback}.
 *
 * The second half pins read attribution: a found read of one rule is
 * attributed to the level at which the same transport session last received
 * that rule, within 24 hours, and the seven attribution keys are null on
 * every day before a user's first recorded delivery.
 */
import { randomUUID } from 'node:crypto';

import { expect, test } from '@playwright/test';

import { admin, psql } from '../helpers/board-store.js';
import {
  RULE_FETCH_ATTRIBUTION_KEYS,
  RULE_GATE_SERIES_KEYS,
} from '../helpers/insights.js';
import { firstJson, McpTestClient } from '../helpers/mcp.js';
import {
  entityIdOf,
  passwordGrantToken,
  provisionE2EUser,
  userRestClient,
} from '../helpers/users.js';

type RuleGateKey = (typeof RULE_GATE_SERIES_KEYS)[number];
type RuleGateDay = Record<RuleGateKey, number>;
type AttributionKey = (typeof RULE_FETCH_ATTRIBUTION_KEYS)[number];
type AttributionDay = Record<AttributionKey, number | null>;
/** The attribution keys next to the total the four buckets add up to. */
type AttributedFetches = AttributionDay & { rule_fetches: number };
type Level = 'full' | 'gate' | 'headline';
type UsageRow = Record<string, unknown>;

const RULE_A = 'rlc_e2ea000000000000.01e2eg8te0';
const RULE_B = 'rlc_e2eb000000000000.01e2eg8te0';
const RULE_C = 'rlc_e2ec000000000000.01e2eg8te0';
const RULE_D = 'rlc_e2ed000000000000.01e2eg8te0';
const RULE_E = 'rlc_e2ee000000000000.01e2eg8te0';
const RULE_PINNED = 'rlc_e2ep000000000000.01e2eg8te0';
const RULE_R1 = 'rlc_e2er100000000000.01e2eg8te0';
const RULE_R2 = 'rlc_e2er200000000000.01e2eg8te0';
const RULE_R3 = 'rlc_e2er300000000000.01e2eg8te0';

const gateBlock = (block: {
  latency: number;
  unavailable: boolean;
  baseline: number;
  delivered: number;
  levels: { full: number; gate: number; headline: number };
  rules: Array<{
    id: string;
    p: number | null;
    level: Level;
    chars: number;
    pinned: boolean;
  }>;
}): Record<string, unknown> => ({
  mode: 'live',
  provider: 'typesafe',
  model: 'e2e-judge',
  latency_ms: block.latency,
  judge_unavailable: block.unavailable,
  bands: { hi: 0.7, lo: 0.3 },
  chars_baseline: block.baseline,
  chars_delivered: block.delivered,
  levels: block.levels,
  rules: block.rules,
});

const day = (values: Partial<RuleGateDay>): RuleGateDay =>
  Object.fromEntries(
    RULE_GATE_SERIES_KEYS.map((key) => [key, values[key] ?? 0])
  ) as RuleGateDay;

const pick = (point: Record<string, unknown>): RuleGateDay =>
  Object.fromEntries(
    RULE_GATE_SERIES_KEYS.map((key) => [key, point[key]])
  ) as RuleGateDay;

/**
 * The seven attribution keys in their fixed order, plus the day's found reads.
 * `null` values: the day is before the user's first recorded delivery.
 */
const attribution = (
  values: number[] | null,
  ruleFetches: number
): AttributedFetches => {
  if (values !== null && values.length !== RULE_FETCH_ATTRIBUTION_KEYS.length) {
    throw new Error(
      `attribution: expected ${RULE_FETCH_ATTRIBUTION_KEYS.length} values`
    );
  }
  return {
    ...(Object.fromEntries(
      RULE_FETCH_ATTRIBUTION_KEYS.map((key, index) => [
        key,
        values === null ? null : values[index],
      ])
    ) as AttributionDay),
    rule_fetches: ruleFetches,
  };
};

const pickAttribution = (
  point: Record<string, unknown>
): AttributedFetches => ({
  ...(Object.fromEntries(
    RULE_FETCH_ATTRIBUTION_KEYS.map((key) => [key, point[key]])
  ) as AttributionDay),
  rule_fetches: point.rule_fetches as number,
});

/** One `rule_gate_stats` entry: every count zero and never judged, unless said. */
const ruleStats = (
  ruleId: string,
  values: Partial<Record<string, number | null>>
): Record<string, unknown> => ({
  rule_id: ruleId,
  calls: 0,
  full: 0,
  gate: 0,
  headline: 0,
  mean_p: null,
  fetches: 0,
  delivered_full: 0,
  delivered_gate: 0,
  delivered_headline: 0,
  fetches_after_full: 0,
  fetches_after_gate: 0,
  fetches_after_headline: 0,
  fetches_unattributed: 0,
  ...values,
});

/** A `build_context` row recording what it delivered, in one transport session. */
const deliveryRow = (
  ownerId: string,
  at: string,
  session: string,
  delivered: Array<[id: string, level: Level]>,
  extra: Record<string, unknown> = {}
): UsageRow => ({
  user_id: ownerId,
  event_type: 'mcp_tool_call',
  agent_name: 'e2e-agent',
  occurred_at: at,
  metadata: {
    tool: 'build_context',
    returned: 0,
    returned_ids: [],
    mcp_session_id: session,
    rules_delivered: delivered.map(([id, level]) => ({ id, level })),
    ...extra,
  },
});

/** A read of one rule by id; `session` null for a read outside any session. */
const readRow = (
  ownerId: string,
  at: string,
  session: string | null,
  ruleId: string,
  found = true
): UsageRow => ({
  user_id: ownerId,
  event_type: 'mcp_tool_call',
  occurred_at: at,
  metadata: {
    tool: 'resource:rule',
    rule_id: ruleId,
    found,
    ...(session !== null && { mcp_session_id: session }),
  },
});

const insertUsage = async (rows: UsageRow[], label: string): Promise<void> => {
  // Rows name different columns; an absent one takes its default (the
  // current time, a count of 1) rather than null.
  const { error } = await admin()
    .from('usage_events')
    .insert(rows, { defaultToNull: false });
  if (error) {
    throw new Error(`${label}: insert usage failed: ${error.message}`);
  }
};

/**
 * A monthly partition of usage_events for a month the fixed-date matrix
 * writes into. A fresh stack has partitions from the current month on, and an
 * older row would land in the default partition: a lookup that reads it would
 * still be right, but it would no longer prove that the candidate lookup
 * crosses a partition boundary. Skips a month that exists, and refuses one
 * the default partition already holds rows for.
 */
const ensureMonthPartition = (
  month: string,
  from: string,
  to: string
): void => {
  const name = `usage_events_${month}`;
  psql(
    'do $$ begin ' +
      `if to_regclass('partitions.${name}') is null then ` +
      'if exists (select 1 from partitions.usage_events_default ' +
      `where occurred_at >= '${from}' and occurred_at < '${to}') then ` +
      `raise exception 'default partition holds rows for ${month}'; ` +
      'end if; ' +
      `create table partitions.${name} partition of public.usage_events ` +
      `for values from ('${from}') to ('${to}'); ` +
      `revoke all on partitions.${name} from anon, authenticated; ` +
      `alter table partitions.${name} enable row level security; ` +
      'end if; end $$;'
  );
};

const cleanupUsers = async (ownerIds: string[]): Promise<void> => {
  const client = admin();
  await client.from('usage_events').delete().in('user_id', ownerIds);
  await client.from('usage_daily').delete().in('user_id', ownerIds);
};

// The prior day carries only a found read and a refusal, so it is present in
// the series through the rule-gate measures alone.
const PRIOR_DAY = day({ rule_fetches: 1, guard_refusals: 1 });
// Today: two gated calls. Unpinned entries judged: A, B, C on the first and
// A, B on the second (5); of those whole: A on the first, A and B on the
// second (3). The pinned entry, which the first call's level totals count as
// whole, is in neither. The second call's judge did not answer.
const TODAY = day({
  rule_gate_calls: 2,
  rules_chars_baseline: 1800,
  rules_chars_delivered: 1400,
  rules_full: 3,
  rules_judged: 5,
  rule_fetches: 1,
  guard_refusals: 3,
  judge_latency_ms_sum: 120,
  judge_unavailable: 1,
  judge_input_tokens: 750,
});

const seedRuleGateUsage = async (ownerId: string): Promise<void> => {
  const startOfToday = new Date();
  startOfToday.setUTCHours(0, 0, 0, 0);
  const priorDay = new Date(startOfToday.getTime() - 12 * 3600 * 1000);

  const { error } = await admin()
    .from('usage_events')
    .insert(
      [
        {
          user_id: ownerId,
          event_type: 'mcp_tool_call',
          agent_name: 'e2e-agent',
          metadata: {
            tool: 'build_context',
            returned: 0,
            returned_ids: [],
            rule_gate: gateBlock({
              latency: 120,
              unavailable: false,
              baseline: 1300,
              // The entries' characters as delivered: 300 + 400 + 150 + 50.
              delivered: 900,
              // Whole: the pinned rule and A.
              levels: { full: 2, gate: 1, headline: 1 },
              rules: [
                {
                  id: RULE_PINNED,
                  p: null,
                  level: 'full',
                  chars: 300,
                  pinned: true,
                },
                {
                  id: RULE_A,
                  p: 0.9,
                  level: 'full',
                  chars: 400,
                  pinned: false,
                },
                {
                  id: RULE_B,
                  p: 0.5,
                  level: 'gate',
                  chars: 150,
                  pinned: false,
                },
                {
                  id: RULE_C,
                  p: 0.1,
                  level: 'headline',
                  chars: 50,
                  pinned: false,
                },
              ],
            }),
          },
        },
        {
          user_id: ownerId,
          event_type: 'mcp_tool_call',
          agent_name: 'e2e-agent',
          metadata: {
            tool: 'build_context',
            returned: 0,
            returned_ids: [],
            rule_gate: gateBlock({
              latency: 0,
              unavailable: true,
              baseline: 500,
              delivered: 500,
              levels: { full: 2, gate: 0, headline: 0 },
              rules: [
                {
                  id: RULE_A,
                  p: null,
                  level: 'full',
                  chars: 300,
                  pinned: false,
                },
                {
                  id: RULE_B,
                  p: null,
                  level: 'full',
                  chars: 200,
                  pinned: false,
                },
              ],
            }),
          },
        },
        // A read that found its rule counts; one that did not is noise.
        {
          user_id: ownerId,
          event_type: 'mcp_tool_call',
          metadata: { tool: 'resource:rule', rule_id: RULE_C, found: true },
        },
        {
          user_id: ownerId,
          event_type: 'mcp_tool_call',
          metadata: { tool: 'resource:rule', rule_id: RULE_B, found: false },
        },
        {
          user_id: ownerId,
          event_type: 'ingest_chunk',
          metadata: {
            guard_refusals: ['commit-guard', 'docs-guard', 'commit-guard'],
          },
        },
        // The judge's tokens; another purpose's extraction is not the judge's.
        {
          user_id: ownerId,
          event_type: 'llm_extraction',
          // Input plus output, as on every model call; the series counts the
          // input alone.
          quantity: 790,
          unit: 'tokens',
          metadata: {
            purpose: 'rule_gate',
            provider: 'typesafe',
            model: 'e2e-judge',
            input_tokens: 750,
            output_tokens: 40,
          },
        },
        {
          user_id: ownerId,
          event_type: 'llm_extraction',
          quantity: 999,
          unit: 'tokens',
          metadata: { purpose: 'extract' },
        },
        {
          user_id: ownerId,
          event_type: 'mcp_tool_call',
          occurred_at: priorDay.toISOString(),
          metadata: { tool: 'resource:rule', rule_id: RULE_A, found: true },
        },
        {
          user_id: ownerId,
          event_type: 'ingest_chunk',
          occurred_at: priorDay.toISOString(),
          metadata: { guard_refusals: ['docs-guard'] },
        },
        // Rows name different columns; an absent one takes its default (the
        // current time, a count of 1) rather than null.
      ],
      { defaultToNull: false }
    );
  if (error) {
    throw new Error(`rule gate seed: insert usage failed: ${error.message}`);
  }
};

/**
 * The rolled path, measured without leaving anything rolled. The rollup takes
 * no user: it stores the window for EVERY active user, and a stored day
 * freezes that user's series, because the reader serves days up to the newest
 * stored one from the table. A sibling spec that adds events today and
 * compares its series with the raw ledger would then disagree with itself on
 * every later run. So the rollup and every read that depends on it run in one
 * transaction that is rolled back, and no other user's stored days move.
 * Inside it the user's series is read as the user, under a session opened for
 * it (a real token names one), and the operator series is read next to every
 * OTHER user's stored days in the same statement, so the difference is
 * exactly this user's share however busy the sibling specs are. psql prints
 * every statement's result; the rollup's count and the two reads carry a
 * tag to be found by.
 */
const rolledInRollback = (
  authUserId: string,
  ownerId: string
): {
  written: number;
  series: Array<Record<string, unknown>>;
  operator: Array<Record<string, unknown>>;
  operatorShare: RuleGateDay[];
} => {
  const sessionId = randomUUID();
  const claims = JSON.stringify({
    sub: authUserId,
    role: 'authenticated',
    session_id: sessionId,
  });
  const sums = RULE_GATE_SERIES_KEYS.map(
    (key) => `sum(u.${key})::int as ${key}`
  ).join(', ');
  const lines = psql(
    "begin; select 'written ' || public.usage_daily_rollup(2); " +
      'insert into auth.sessions (id, user_id, created_at, updated_at) ' +
      `values ('${sessionId}', '${authUserId}', now(), now()); ` +
      `select set_config('request.jwt.claims', '${claims}', true); ` +
      'set local role authenticated; ' +
      "select 'series ' || public.dashboard_metrics_series(2)::text; " +
      'reset role; ' +
      "select 'operator ' || json_build_object(" +
      "'instance', public.instance_metrics_series(2), " +
      "'others', (select coalesce(json_object_agg(to_char(o.day, 'YYYY-MM-DD'), " +
      `row_to_json(o)), '{}'::json) from (select u.day, ${sums} ` +
      `from public.usage_daily u where u.user_id <> '${ownerId}' ` +
      "and u.day >= (date_trunc('day', now()) - interval '1 day')::date " +
      'group by u.day) o))::text; ' +
      'rollback;'
  ).split('\n');
  const tagged = <T>(tag: string): T => {
    const line = lines.find((entry) => entry.startsWith(`${tag} `));
    if (!line) {
      throw new Error(`rolled-path read returned no ${tag} row`);
    }
    return JSON.parse(line.slice(tag.length + 1)) as T;
  };
  const { instance, others } = tagged<{
    instance: Array<Record<string, unknown>>;
    others: Record<string, Record<string, number>>;
  }>('operator');
  return {
    written: tagged<number>('written'),
    series: tagged<Array<Record<string, unknown>>>('series'),
    operator: instance,
    operatorShare: instance.map((point) => {
      const other = others[point.date as string] ?? {};
      return Object.fromEntries(
        RULE_GATE_SERIES_KEYS.map((key) => [
          key,
          (point[key] as number) - (other[key] ?? 0),
        ])
      ) as RuleGateDay;
    }),
  };
};

/**
 * The statements that read the user's series AS that user inside a psql
 * transaction: a session row (a real token names one), the claims, the role,
 * and the read, tagged `<tag>:<ownerId>` to be found by in psql's output.
 */
const seriesAsSql = (
  user: { authUserId: string; ownerId: string },
  tag: string,
  days: number
): string => {
  const sessionId = randomUUID();
  const claims = JSON.stringify({
    sub: user.authUserId,
    role: 'authenticated',
    session_id: sessionId,
  });
  return (
    'insert into auth.sessions (id, user_id, created_at, updated_at) ' +
    `values ('${sessionId}', '${user.authUserId}', now(), now()); ` +
    `select set_config('request.jwt.claims', '${claims}', true); ` +
    'set local role authenticated; ' +
    `select '${tag}:${user.ownerId} ' || public.dashboard_metrics_series(${days})::text; ` +
    'reset role; '
  );
};

/** The row of psql's output that carries `tag`, parsed as JSON. */
const taggedLine = <T>(lines: string[], tag: string): T => {
  const line = lines.find((entry) => entry.startsWith(`${tag} `));
  if (!line) {
    throw new Error(`rolled-path read returned no ${tag} row`);
  }
  return JSON.parse(line.slice(tag.length + 1)) as T;
};

/**
 * The rolled path for several users at once, in one rolled-back transaction
 * like {@link rolledInRollback}: the rollup, each user's series read as that
 * user, a SECOND rollup and the series again (`repeated` must equal `first`:
 * a rollup that rewrites the same days is stable), then the operator series
 * over these users' stored days only. Sibling specs' stored days are deleted
 * inside the transaction first, so a stranger's read on an uncovered day
 * cannot turn an operator day null; the rollback puts them back.
 */
const rolledForUsers = (
  users: Array<{ authUserId: string; ownerId: string }>,
  days: number
): {
  first: Record<string, Array<Record<string, unknown>>>;
  repeated: Record<string, Array<Record<string, unknown>>>;
  operator: Array<Record<string, unknown>>;
} => {
  const kept = users.map((user) => `'${user.ownerId}'`).join(', ');
  const lines = psql(
    'begin; ' +
      `select 'rollup ' || public.usage_daily_rollup(${days}); ` +
      users.map((user) => seriesAsSql(user, 'first', days)).join('') +
      `select 'rollup ' || public.usage_daily_rollup(${days}); ` +
      users.map((user) => seriesAsSql(user, 'repeated', days)).join('') +
      `delete from public.usage_daily where user_id not in (${kept}); ` +
      `select 'operator ' || public.instance_metrics_series(${days})::text; ` +
      'rollback;'
  ).split('\n');
  const tagged = <T>(tag: string): T => taggedLine<T>(lines, tag);
  const perUser = (
    tag: string
  ): Record<string, Array<Record<string, unknown>>> =>
    Object.fromEntries(
      users.map((user) => [
        user.ownerId,
        tagged<Array<Record<string, unknown>>>(`${tag}:${user.ownerId}`),
      ])
    );
  return {
    first: perUser('first'),
    repeated: perUser('repeated'),
    operator: tagged<Array<Record<string, unknown>>>('operator'),
  };
};

test.describe('rule gate series', () => {
  test('pins the gate numbers on every reader', async () => {
    const user = await provisionE2EUser('rule-gate-series@zm.e2e');
    const client = admin();
    const { data: profile, error: profileError } = await client
      .from('profiles')
      .select('id')
      .eq('user_id', user.id)
      .single();
    expect(profileError).toBeNull();
    const ownerId = (profile as { id: string }).id;

    try {
      await seedRuleGateUsage(ownerId);
      const rest = userRestClient(await passwordGrantToken(user));

      // The judge's tokens are no extraction spend: only the other purpose's
      // 999 count against the extraction allowance.
      const { data: spent, error: spendError } = await client.rpc(
        'policy_spend',
        { p_budget_id: 'extraction', p_window_days: 30, p_subject_id: ownerId }
      );
      expect(spendError).toBeNull();
      expect(spent).toBe(999);

      // Live: nothing rolled for this user yet, so both days are computed.
      const { data: live, error: liveError } = await rest.rpc(
        'dashboard_metrics_series',
        { p_days: 2 }
      );
      expect(liveError).toBeNull();
      const livePoints = live as Array<Record<string, unknown>>;
      expect(livePoints).toHaveLength(2);
      expect(pick(livePoints[0]!)).toEqual(PRIOR_DAY);
      expect(pick(livePoints[1]!)).toEqual(TODAY);
      expect(livePoints[1]!.recall_calls).toBe(2);
      // No row of this user's records what it delivered, so attribution is
      // not measured on either day: null, not zero, next to the found reads.
      expect(livePoints.map(pickAttribution)).toEqual([
        attribution(null, 1),
        attribution(null, 1),
      ]);

      // Rolled: the same numbers once the rollup has stored both days, and
      // this user's share of the operator's instance-wide sums.
      const rolled = rolledInRollback(user.id, ownerId);
      // Both of this user's days were stored, so both reads below come from
      // the table, not from the live tail.
      expect(rolled.written).toBeGreaterThanOrEqual(2);
      expect(rolled.series.map(pick)).toEqual([PRIOR_DAY, TODAY]);
      expect(rolled.operatorShare).toEqual([PRIOR_DAY, TODAY]);
      expect(rolled.series.map(pickAttribution)).toEqual([
        attribution(null, 1),
        attribution(null, 1),
      ]);
      // An uncovered read on each day: the operator's day is not measured
      // either, whatever the other users did.
      for (const point of rolled.operator) {
        for (const key of RULE_FETCH_ATTRIBUTION_KEYS) {
          expect(point[key]).toBeNull();
        }
      }

      // Per rule: unpinned entries only, found reads only, stable order. The
      // reads were never preceded by a recorded delivery: unattributed.
      const { data: stats, error: statsError } = await rest.rpc(
        'rule_gate_stats',
        { p_days: 2 }
      );
      expect(statsError).toBeNull();
      expect(stats).toEqual({
        rules: [
          ruleStats(RULE_A, {
            calls: 2,
            full: 2,
            mean_p: 0.9,
            fetches: 1,
            fetches_unattributed: 1,
          }),
          ruleStats(RULE_B, { calls: 2, full: 1, gate: 1, mean_p: 0.5 }),
          ruleStats(RULE_C, {
            calls: 1,
            headline: 1,
            mean_p: 0.1,
            fetches: 1,
            fetches_unattributed: 1,
          }),
        ],
        refusals: [
          { guard: 'commit-guard', count: 2 },
          { guard: 'docs-guard', count: 2 },
        ],
      });
    } finally {
      await cleanupUsers([ownerId]);
    }
  });

  test('attributes each found read to what its session last received', async () => {
    const userU = await provisionE2EUser('rule-fetch-attribution@zm.e2e');
    const userV = await provisionE2EUser('rule-fetch-attribution-b@zm.e2e');
    const ownerU = await entityIdOf(userU.id);
    const ownerV = await entityIdOf(userV.id);
    const S1 = 'e2e-attribution-session-1';
    const S2 = 'e2e-attribution-session-2';
    const S3 = 'e2e-attribution-session-3';
    const S4 = 'e2e-attribution-session-4';

    try {
      // The matrix spans a month boundary at fixed dates; both months need
      // their own partition for the lookup to cross one.
      ensureMonthPartition(
        '2026_03',
        '2026-03-01T00:00:00Z',
        '2026-04-01T00:00:00Z'
      );
      ensureMonthPartition(
        '2026_04',
        '2026-04-01T00:00:00Z',
        '2026-05-01T00:00:00Z'
      );

      await insertUsage(
        [
          // A day before any recorded delivery: its read counts, but the
          // attribution keys stay null.
          readRow(ownerU, '2026-03-30T12:00:00Z', S1, RULE_A),
          // Two sessions deliver D, 25 and 23 hours before its reads on
          // the next day.
          deliveryRow(ownerU, '2026-03-31T05:00:00Z', S3, [
            [RULE_D, 'headline'],
          ]),
          deliveryRow(ownerU, '2026-03-31T08:00:00Z', S4, [[RULE_D, 'gate']]),
          // Late on the 31st, in the session that reads early on the 1st:
          // the candidate lies before p_from, across midnight and a month.
          deliveryRow(ownerU, '2026-03-31T23:30:00Z', S1, [
            [RULE_A, 'headline'],
            [RULE_B, 'gate'],
            [RULE_PINNED, 'full'],
          ]),
          readRow(ownerU, '2026-04-01T00:10:00Z', S1, RULE_A), // after_headline
          readRow(ownerU, '2026-04-01T00:20:00Z', S1, RULE_B), // after_gate
          readRow(ownerU, '2026-04-01T00:25:00Z', S1, RULE_PINNED), // after_full
          readRow(ownerU, '2026-04-01T00:30:00Z', S1, RULE_A, false), // not counted
          readRow(ownerU, '2026-04-01T00:35:00Z', null, RULE_A), // unattributed
          // Shadow mode: the judge would have headlined A, the session
          // received it whole.
          deliveryRow(ownerU, '2026-04-01T00:40:00Z', S2, [[RULE_A, 'full']], {
            rule_gate: {
              ...gateBlock({
                latency: 10,
                unavailable: false,
                baseline: 400,
                delivered: 400,
                levels: { full: 0, gate: 0, headline: 1 },
                rules: [
                  {
                    id: RULE_A,
                    p: 0.1,
                    level: 'headline',
                    chars: 400,
                    pinned: false,
                  },
                ],
              }),
              mode: 'shadow',
            },
          }),
          readRow(ownerU, '2026-04-01T00:45:00Z', S2, RULE_A), // after_full
          readRow(ownerU, '2026-04-01T00:50:00Z', S1, RULE_A), // after_headline: S2 is not S1
          // The judge did not answer: whole.
          deliveryRow(ownerU, '2026-04-01T01:00:00Z', S1, [[RULE_A, 'full']], {
            rule_gate: gateBlock({
              latency: 0,
              unavailable: true,
              baseline: 400,
              delivered: 400,
              levels: { full: 1, gate: 0, headline: 0 },
              rules: [
                {
                  id: RULE_A,
                  p: null,
                  level: 'full',
                  chars: 400,
                  pinned: false,
                },
              ],
            }),
          }),
          readRow(ownerU, '2026-04-01T01:05:00Z', S1, RULE_A), // after_full: latest wins
          // Fitted: the judge said whole, the session received a headline.
          deliveryRow(
            ownerU,
            '2026-04-01T02:00:00Z',
            S1,
            [[RULE_C, 'headline']],
            {
              rule_gate: gateBlock({
                latency: 20,
                unavailable: false,
                baseline: 500,
                delivered: 500,
                levels: { full: 1, gate: 0, headline: 0 },
                rules: [
                  {
                    id: RULE_C,
                    p: 0.8,
                    level: 'full',
                    chars: 500,
                    pinned: false,
                  },
                ],
              }),
            }
          ),
          readRow(ownerU, '2026-04-01T02:05:00Z', S1, RULE_B), // unattributed: newer call without B
          // A failed call records nothing it delivered: not a candidate.
          {
            user_id: ownerU,
            event_type: 'mcp_tool_call',
            occurred_at: '2026-04-01T02:07:00Z',
            metadata: {
              tool: 'build_context',
              error: true,
              mcp_session_id: S1,
            },
          },
          readRow(ownerU, '2026-04-01T02:10:00Z', S1, RULE_C), // after_headline
          // Another user's session with the same id is not this user's.
          deliveryRow(ownerV, '2026-04-01T03:00:00Z', S1, [[RULE_E, 'full']]),
          readRow(ownerU, '2026-04-01T03:05:00Z', S1, RULE_E), // unattributed
          readRow(ownerU, '2026-04-01T06:00:00Z', S3, RULE_D), // unattributed: 25 h
          readRow(ownerU, '2026-04-01T07:00:00Z', S4, RULE_D), // after_gate: 23 h
        ],
        'attribution seed'
      );

      // The delivery and the read it attributes sit in different partitions.
      const partitions = psql(
        "select string_agg(n.nspname || '.' || c.relname, ' ' order by e.occurred_at) " +
          'from public.usage_events e ' +
          'join pg_class c on c.oid = e.tableoid ' +
          'join pg_namespace n on n.oid = c.relnamespace ' +
          `where e.user_id = '${ownerU}' ` +
          "and e.occurred_at in ('2026-03-31T23:30:00Z', '2026-04-01T00:10:00Z')"
      );
      expect(partitions).toBe(
        'partitions.usage_events_2026_03 partitions.usage_events_2026_04'
      );

      const read = JSON.parse(
        psql(
          'select json_build_object(' +
            "'all', (select coalesce(json_agg(r order by r.day), '[]'::json) " +
            `from private.usage_daily_rows('${ownerU}', '2026-03-30T00:00:00Z', '2026-04-02T00:00:00Z') r), ` +
            "'april', (select coalesce(json_agg(r order by r.day), '[]'::json) " +
            `from private.usage_daily_rows('${ownerU}', '2026-04-01T00:00:00Z', '2026-04-02T00:00:00Z') r))::text`
        )
      ) as {
        all: Array<Record<string, unknown>>;
        april: Array<Record<string, unknown>>;
      };
      const days = Object.fromEntries(
        read.all.map((row) => [row.day as string, row])
      );
      expect(Object.keys(days).sort()).toEqual([
        '2026-03-30',
        '2026-03-31',
        '2026-04-01',
      ]);
      expect(pickAttribution(days['2026-03-30']!)).toEqual(
        attribution(null, 1)
      );
      expect(pickAttribution(days['2026-03-31']!)).toEqual(
        attribution([1, 2, 2, 0, 0, 0, 0], 0)
      );
      expect(pickAttribution(days['2026-04-01']!)).toEqual(
        attribution([2, 0, 1, 3, 2, 3, 4], 12)
      );
      // A candidate before p_from is still found.
      expect(read.april).toHaveLength(1);
      expect(pickAttribution(read.april[0]!)).toEqual(
        pickAttribution(days['2026-04-01']!)
      );
      // From coverage on, the four buckets add up to the day's found reads.
      for (const covered of ['2026-03-31', '2026-04-01']) {
        const point = pickAttribution(days[covered]!);
        expect(
          point.rule_fetches_after_full! +
            point.rule_fetches_after_gate! +
            point.rule_fetches_after_headline! +
            point.rule_fetches_unattributed!
        ).toBe(point.rule_fetches);
      }
    } finally {
      await cleanupUsers([ownerU, ownerV]);
    }
  });

  test('pins the window edge, the same-instant call and the tie between two', async () => {
    const userT = await provisionE2EUser('rule-fetch-attribution-c@zm.e2e');
    const ownerT = await entityIdOf(userT.id);
    const S5 = 'e2e-attribution-session-5';
    const S6 = 'e2e-attribution-session-6';
    const S7 = 'e2e-attribution-session-7';
    const S8 = 'e2e-attribution-session-8';
    // The two same-instant candidates get explicit ids: the table's default
    // id leads with a random part, so insert order says nothing about id
    // order. They differ in one digit only, so every collation agrees.
    const TIE_LOW = 'usg_e2etye0000000001.01e2eg8te0';
    const TIE_HIGH = 'usg_e2etye0000000002.01e2eg8te0';

    try {
      ensureMonthPartition(
        '2026_04',
        '2026-04-01T00:00:00Z',
        '2026-05-01T00:00:00Z'
      );

      await insertUsage(
        [
          // Exactly 24 hours before its read: the window's edge is inside it.
          deliveryRow(ownerT, '2026-04-02T06:00:00Z', S5, [[RULE_A, 'gate']]),
          readRow(ownerT, '2026-04-03T06:00:00Z', S5, RULE_A), // after_gate: 24 h
          // A call at the read's own instant is not earlier, so it is not a
          // candidate: the read falls to the session's older call...
          deliveryRow(ownerT, '2026-04-03T07:00:00Z', S6, [
            [RULE_B, 'headline'],
          ]),
          deliveryRow(ownerT, '2026-04-03T08:00:00Z', S6, [[RULE_B, 'full']]),
          readRow(ownerT, '2026-04-03T08:00:00Z', S6, RULE_B), // after_headline
          // ...or to no delivery when the session has none.
          deliveryRow(ownerT, '2026-04-03T09:00:00Z', S7, [[RULE_C, 'full']]),
          readRow(ownerT, '2026-04-03T09:00:00Z', S7, RULE_C), // unattributed
          // Two calls of one session at the same instant, the rule at two
          // levels: the greater id wins. The winner is inserted first, so
          // neither insert order nor physical order is what decides.
          {
            ...deliveryRow(ownerT, '2026-04-03T10:00:00Z', S8, [
              [RULE_D, 'gate'],
            ]),
            id: TIE_HIGH,
          },
          {
            ...deliveryRow(ownerT, '2026-04-03T10:00:00Z', S8, [
              [RULE_D, 'headline'],
            ]),
            id: TIE_LOW,
          },
          readRow(ownerT, '2026-04-03T10:05:00Z', S8, RULE_D), // after_gate
        ],
        'attribution edges seed'
      );

      // Each read's bucket, in the order of the reads. The 24 h candidate
      // lies before p_from and is still found.
      const buckets = psql(
        "select string_agg(a.bucket, ' ' order by a.occurred_at) " +
          `from private.rule_fetch_attribution('${ownerT}', '2026-04-03T00:00:00Z', '2026-04-04T00:00:00Z') a`
      );
      expect(buckets).toBe('after_gate after_headline unattributed after_gate');

      // Per day: every delivered entry counted at its level, and the four
      // buckets adding up to the day's reads.
      const rows = JSON.parse(
        psql(
          "select coalesce(json_agg(r order by r.day), '[]'::json)::text " +
            `from private.usage_daily_rows('${ownerT}', '2026-04-02T00:00:00Z', '2026-04-04T00:00:00Z') r`
        )
      ) as Array<Record<string, unknown>>;
      expect(rows.map((row) => row.day)).toEqual(['2026-04-02', '2026-04-03']);
      expect(pickAttribution(rows[0]!)).toEqual(
        attribution([0, 1, 0, 0, 0, 0, 0], 0)
      );
      expect(pickAttribution(rows[1]!)).toEqual(
        attribution([2, 1, 2, 0, 2, 1, 1], 4)
      );
    } finally {
      await cleanupUsers([ownerT]);
    }
  });

  test('every reader agrees: null before coverage, zero on a quiet covered day, the operator only when covered', async () => {
    const userX = await provisionE2EUser('rule-fetch-readers-a@zm.e2e');
    const userW = await provisionE2EUser('rule-fetch-readers-b@zm.e2e');
    const ownerX = await entityIdOf(userX.id);
    const ownerW = await entityIdOf(userW.id);
    const SX = 'e2e-readers-session-x';
    const SW = 'e2e-readers-session-w';

    // Four days ending today (UTC): D0 is three days ago.
    const startOfToday = new Date();
    startOfToday.setUTCHours(0, 0, 0, 0);
    const at = (dayIndex: number, hours: number, minutes: number): string =>
      new Date(
        startOfToday.getTime() -
          (3 - dayIndex) * 86_400_000 +
          hours * 3_600_000 +
          minutes * 60_000
      ).toISOString();
    const dates = [0, 1, 2, 3].map((dayIndex) =>
      at(dayIndex, 0, 0).slice(0, 10)
    );

    // X is covered from D1; W only from D3, after its read on D2.
    const X_DAYS = [
      attribution(null, 0),
      attribution([0, 0, 1, 0, 0, 1, 0], 1),
      attribution([0, 0, 0, 0, 0, 0, 0], 0),
      attribution([1, 1, 0, 0, 1, 0, 1], 2),
    ];
    const W_DAYS = [
      attribution(null, 0),
      attribution(null, 0),
      attribution(null, 1),
      attribution([0, 0, 1, 0, 0, 1, 0], 1),
    ];
    // Over X and W only: null while a counted read belongs to an uncovered
    // user-day (D2) or no user-day is covered (D0), the sum otherwise.
    const OPERATOR_DAYS = [
      attribution(null, 0),
      attribution([0, 0, 1, 0, 0, 1, 0], 1),
      attribution(null, 1),
      attribution([1, 1, 1, 0, 1, 1, 1], 3),
    ];

    let mcp: McpTestClient | undefined;
    try {
      await insertUsage(
        [
          deliveryRow(ownerX, at(1, 10, 0), SX, [[RULE_R1, 'headline']]),
          readRow(ownerX, at(1, 10, 5), SX, RULE_R1),
          deliveryRow(ownerX, at(3, 0, 1), SX, [
            [RULE_R1, 'full'],
            [RULE_R2, 'gate'],
          ]),
          readRow(ownerX, at(3, 0, 2), SX, RULE_R2),
          readRow(ownerX, at(3, 0, 3), null, RULE_R1),
          readRow(ownerW, at(2, 11, 0), SW, RULE_R3),
          deliveryRow(ownerW, at(3, 0, 1), SW, [[RULE_R3, 'headline']]),
          readRow(ownerW, at(3, 0, 2), SW, RULE_R3),
        ],
        'readers seed'
      );

      const tokenX = await passwordGrantToken(userX);
      const tokenW = await passwordGrantToken(userW);

      // Live, as each user.
      const liveAs = async (
        token: string
      ): Promise<Array<Record<string, unknown>>> => {
        const { data, error } = await userRestClient(token).rpc(
          'dashboard_metrics_series',
          { p_days: 4 }
        );
        expect(error).toBeNull();
        return data as Array<Record<string, unknown>>;
      };
      const liveX = await liveAs(tokenX);
      expect(liveX.map((point) => point.date)).toEqual(dates);
      expect(liveX.map(pickAttribution)).toEqual(X_DAYS);
      const liveW = await liveAs(tokenW);
      expect(liveW.map(pickAttribution)).toEqual(W_DAYS);

      // Export, as W: the contract carries the nulls through.
      mcp = await McpTestClient.connect(tokenW);
      const exported = firstJson<{
        series: Array<Record<string, unknown>>;
      }>(await mcp.callTool('export_metrics', { days: 4 }));
      expect(exported.series.map((point) => point.date)).toEqual(dates);
      expect(exported.series.map(pickAttribution)).toEqual(W_DAYS);

      // Rolled: the stored days say the same, a second rollup changes
      // nothing, and the operator sees the two users' days together.
      const rolled = rolledForUsers(
        [
          { authUserId: userX.id, ownerId: ownerX },
          { authUserId: userW.id, ownerId: ownerW },
        ],
        4
      );
      expect(rolled.first[ownerX]!.map(pickAttribution)).toEqual(X_DAYS);
      expect(rolled.first[ownerW]!.map(pickAttribution)).toEqual(W_DAYS);
      expect(rolled.repeated).toEqual(rolled.first);
      expect(rolled.operator.map((point) => point.date)).toEqual(dates);
      expect(rolled.operator.map(pickAttribution)).toEqual(OPERATOR_DAYS);

      // Per rule: every rule delivered or read, in rule id order when none
      // was judged; a read before coverage is unattributed.
      const statsAs = async (token: string): Promise<unknown> => {
        const { data, error } = await userRestClient(token).rpc(
          'rule_gate_stats',
          { p_days: 4 }
        );
        expect(error).toBeNull();
        return data;
      };
      expect(await statsAs(tokenX)).toEqual({
        rules: [
          ruleStats(RULE_R1, {
            fetches: 2,
            delivered_full: 1,
            delivered_headline: 1,
            fetches_after_headline: 1,
            fetches_unattributed: 1,
          }),
          ruleStats(RULE_R2, {
            fetches: 1,
            delivered_gate: 1,
            fetches_after_gate: 1,
          }),
        ],
        refusals: [],
      });
      expect(await statsAs(tokenW)).toEqual({
        rules: [
          ruleStats(RULE_R3, {
            fetches: 2,
            delivered_headline: 1,
            fetches_after_headline: 1,
            fetches_unattributed: 1,
          }),
        ],
        refusals: [],
      });
    } finally {
      await mcp?.close();
      await cleanupUsers([ownerX, ownerW]);
    }
  });

  test('keeps a stored day null until the rollup rewrites it, when coverage starts that day', async () => {
    const user = await provisionE2EUser('rule-fetch-snapshot@zm.e2e');
    const ownerId = await entityIdOf(user.id);
    const S = 'e2e-snapshot-session';
    // Today (UTC): the read a second after midnight, the first recorded
    // delivery a second later. The rollup runs between the two, so its stored
    // row holds the read with the attribution not yet measured.
    const startOfToday = new Date();
    startOfToday.setUTCHours(0, 0, 0, 0);
    const at = (seconds: number): string =>
      new Date(startOfToday.getTime() + seconds * 1_000).toISOString();
    const row = (
      occurredAt: string,
      metadata: Record<string, unknown>
    ): string =>
      'insert into public.usage_events (user_id, event_type, occurred_at, metadata) ' +
      `values ('${ownerId}', 'mcp_tool_call', '${occurredAt}', ` +
      `'${JSON.stringify(metadata)}'::jsonb); `;

    try {
      const lines = psql(
        'begin; ' +
          row(at(1), {
            tool: 'resource:rule',
            rule_id: RULE_R1,
            found: true,
            mcp_session_id: S,
          }) +
          `select 'rollup ' || public.usage_daily_rollup(1); ` +
          row(at(2), {
            tool: 'build_context',
            returned: 0,
            returned_ids: [],
            mcp_session_id: S,
            rules_delivered: [{ id: RULE_R1, level: 'headline' }],
          }) +
          seriesAsSql({ authUserId: user.id, ownerId }, 'stored', 1) +
          `select 'rollup ' || public.usage_daily_rollup(1); ` +
          seriesAsSql({ authUserId: user.id, ownerId }, 'rewritten', 1) +
          'rollback;'
      ).split('\n');
      const stored = taggedLine<Array<Record<string, unknown>>>(
        lines,
        `stored:${ownerId}`
      );
      const rewritten = taggedLine<Array<Record<string, unknown>>>(
        lines,
        `rewritten:${ownerId}`
      );

      // The stored day is a snapshot: its read counts, and the seven keys it
      // stored as "not measured" stay null even though the user is covered
      // from today on. Zero would claim a measurement nobody took, and the
      // four buckets would no longer add up to the day's reads.
      expect(stored).toHaveLength(1);
      expect(stored[0]!.date).toBe(at(0).slice(0, 10));
      expect(pickAttribution(stored[0]!)).toEqual(attribution(null, 1));

      // The next rollup rewrites the day with the measure taken: the read
      // came before the delivery, so it is unattributed, and the delivered
      // entry is counted at its level.
      expect(rewritten).toHaveLength(1);
      expect(pickAttribution(rewritten[0]!)).toEqual(
        attribution([0, 0, 1, 0, 0, 0, 1], 1)
      );
      const point = pickAttribution(rewritten[0]!);
      expect(
        point.rule_fetches_after_full! +
          point.rule_fetches_after_gate! +
          point.rule_fetches_after_headline! +
          point.rule_fetches_unattributed!
      ).toBe(point.rule_fetches);
    } finally {
      await cleanupUsers([ownerId]);
    }
  });
});
