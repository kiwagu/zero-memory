/**
 * The raw-log retention, end to end through the SQL that applies it.
 *
 * The usage ledger and the audit log are append-only and would otherwise grow
 * without bound, so the daily upkeep drops what is past the retention horizon:
 * whole monthly partitions of usage_events whose month has ended before it
 * (plus stray rows in the default partition), and audit rows older than it.
 * Long-range numbers survive in the daily rollup, which is why the dashboard's
 * lifetime count reads the rollup rather than the raw ledger.
 *
 * The partition cases run inside a psql transaction that is rolled back, on
 * months of 2001 that no other spec writes to, so nothing here outlives it.
 */
import { expect, test } from '@playwright/test';

import { admin, psql } from '../helpers/board-store.js';
import {
  entityIdOf,
  passwordGrantToken,
  provisionE2EUser,
  userRestClient,
} from '../helpers/users.js';

/** Days from 2001-02-15 to now: a horizon whose cutoff falls inside February 2001. */
const KEEP_TO_MID_FEBRUARY_2001 = `(current_date - date '2001-02-15')`;

test.describe('usage retention', () => {
  test('drops the monthly partitions that ended before the horizon and keeps the one it reaches', () => {
    const lines = psql(
      'begin; ' +
        "create table partitions.usage_events_2001_01 partition of public.usage_events for values from ('2001-01-01') to ('2001-02-01'); " +
        "create table partitions.usage_events_2001_02 partition of public.usage_events for values from ('2001-02-01') to ('2001-03-01'); " +
        "select 'dropped ' || public.usage_events_drop_expired_partitions(" +
        `${KEEP_TO_MID_FEBRUARY_2001}); ` +
        "select 'january ' || coalesce(to_regclass('partitions.usage_events_2001_01')::text, 'gone'); " +
        "select 'february ' || coalesce(to_regclass('partitions.usage_events_2001_02')::text, 'gone'); " +
        'rollback;'
    ).split('\n');

    expect(lines).toContain('dropped 1');
    expect(lines).toContain('january gone');
    expect(lines).toContain('february partitions.usage_events_2001_02');
  });

  test('deletes rows in the default partition older than the horizon, and only those', async () => {
    const email = `retention-default-${Date.now()}@zm.e2e`;
    const user = await provisionE2EUser(email);
    const ownerId = await entityIdOf(user.id);
    const event = (occurredAt: string): string =>
      `('${ownerId}', 'embedding', 1, 'tokens', '${occurredAt}', '{}'::jsonb)`;

    // No partition covers 2000 or March 2001, so both rows land in the
    // default partition: one on each side of the mid-February cutoff.
    const lines = psql(
      'begin; ' +
        'insert into public.usage_events (user_id, event_type, quantity, unit, occurred_at, metadata) values ' +
        `${event('2000-06-01T00:00:00Z')}, ${event('2001-03-10T00:00:00Z')}; ` +
        "select 'before ' || count(*) from partitions.usage_events_default " +
        `where user_id = '${ownerId}'; ` +
        `select public.usage_events_drop_expired_partitions(${KEEP_TO_MID_FEBRUARY_2001}); ` +
        "select 'after ' || string_agg(to_char(occurred_at, 'YYYY-MM-DD'), ',') " +
        `from partitions.usage_events_default where user_id = '${ownerId}'; ` +
        'rollback;'
    ).split('\n');

    expect(lines).toContain('before 2');
    expect(lines).toContain('after 2001-03-10');
  });

  test('deletes audit rows older than the horizon and keeps the newer ones, at the line', () => {
    const marker = `retention-audit-${Date.now()}`;
    const row = (offset: string): string =>
      `('${marker}', now() - interval '60 days' ${offset}, 'e2e-retention', 'ok')`;

    const lines = psql(
      'begin; ' +
        'insert into public.audit_log (request_id, occurred_at, command, outcome) values ' +
        `${row("- interval '1 minute'")}, ${row("+ interval '1 minute'")}; ` +
        'select public.audit_log_prune(60); ' +
        "select 'kept ' || count(*) || ' newer ' || " +
        "count(*) filter (where occurred_at > now() - interval '60 days') " +
        `from public.audit_log where request_id = '${marker}'; ` +
        'rollback;'
    ).split('\n');

    expect(lines).toContain('kept 1 newer 1');
  });

  test('answers only the service role: a signed-in user cannot prune', async () => {
    const email = `retention-grant-${Date.now()}@zm.e2e`;
    const user = await provisionE2EUser(email);
    const client = userRestClient(await passwordGrantToken(user));

    const partitions = await client.rpc(
      'usage_events_drop_expired_partitions',
      {
        p_keep_days: 1,
      }
    );
    const audit = await client.rpc('audit_log_prune', { p_keep_days: 1 });

    expect(partitions.error?.message).toMatch(/permission denied/i);
    expect(audit.error?.message).toMatch(/permission denied/i);
  });

  test("counts a user's lifetime recalls from the rollup, including days whose raw events are gone", async () => {
    const email = `retention-lifetime-${Date.now()}@zm.e2e`;
    const user = await provisionE2EUser(email);
    const ownerId = await entityIdOf(user.id);
    const service = admin();

    // A rolled-up day long past the horizon (its raw events no longer exist)…
    const { error: rolledError } = await service
      .from('usage_daily')
      .insert({ day: '2001-01-15', user_id: ownerId, recall_calls: 5 });
    expect(rolledError).toBeNull();
    // …and today's recalls, not rolled up yet: the live tail.
    const recall = {
      user_id: ownerId,
      event_type: 'mcp_tool_call',
      quantity: 1,
      unit: 'count',
      metadata: { tool: 'recall' },
    };
    const { error: rawError } = await service
      .from('usage_events')
      .insert([recall, recall, recall]);
    expect(rawError).toBeNull();

    const client = userRestClient(await passwordGrantToken(user));
    const { data, error } = await client.rpc('dashboard_lifetime');

    expect(error).toBeNull();
    expect(data).toEqual({ recall_calls: 8 });
  });
});
