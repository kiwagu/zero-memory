import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  type BuildContextOutput,
  type ContextRule,
  type RecallOutput,
  ruleCandidateIdSchema,
  type RuleGateBlock,
} from '@workspace/contracts';
import type { ICommandBus, IQueryBus } from '@workspace/cqrs';
import { buildMcpServer } from '@workspace/mcp';
import type { IUsageRecorder, UsageEvent } from '@workspace/usage';
import { describe, expect, it, vi } from 'vitest';

import {
  recordRememberResult,
  recordResourceRead,
  recordToolInvocation,
  recordToolResult,
} from './metering.js';

/**
 * End-to-end of the metering seam: a real MCP client calls a tool,
 * the request flows through buildMcpServer's dispatch into the pre-execution
 * (onToolInvocation) and post-result (onToolResult) hooks, which drive the
 * shared metering helpers. Asserts the usage_events payloads the dashboard will
 * aggregate — no live DB, but the whole in-process wiring is exercised.
 */

// Fixtures cast past the branded id types — only the `.id` strings matter to
// the metering seam under test.
const buildContextOutput = {
  memories: [
    { id: 'mem_a', content: 'a', kind: 'fact', scope: 'user', created_at: 't' },
    { id: 'mem_b', content: 'b', kind: 'fact', scope: 'user', created_at: 't' },
  ],
  entities: [{ id: 'ent_x', name: 'x', type: 'concept' }],
  edges: [],
  linked_memories: [
    { id: 'mem_c', content: 'c', kind: 'fact', scope: 'user', created_at: 't' },
  ],
  recent: [
    { id: 'mem_d', content: 'd', kind: 'fact', scope: 'user', created_at: 't' },
  ],
} as unknown as BuildContextOutput;

const recallOutput = {
  memories: [
    {
      id: 'mem_r1',
      content: 'r1',
      kind: 'gotcha',
      scope: 'user',
      visibility: 'private',
      created_at: 't',
      score: 0.9,
      disputed: false,
      dispute_id: null,
      dispute_with: null,
    },
  ],
} as unknown as RecallOutput;

// Discriminate the query structurally (build_context carries `topic`, recall
// carries `query`) to avoid a test-only dependency on @workspace/queries.
const queryBus = {
  execute: vi.fn(async (query: Record<string, unknown>) => {
    if ('topic' in query) {
      return buildContextOutput;
    }
    if ('query' in query) {
      return recallOutput;
    }
    throw new Error('unexpected query');
  }),
} as unknown as IQueryBus;

const commandBus = {
  execute: vi.fn(),
} as unknown as ICommandBus;

const RULE_ID = ruleCandidateIdSchema.parse('rlc_0123456789abcdef.0123456789');
const FIRST_RULE_ID = ruleCandidateIdSchema.parse(
  'rlc_1111111111111111.1111111111'
);
const SECOND_RULE_ID = ruleCandidateIdSchema.parse(
  'rlc_2222222222222222.2222222222'
);
const THIRD_RULE_ID = ruleCandidateIdSchema.parse(
  'rlc_3333333333333333.3333333333'
);

const promotedRule: ContextRule = {
  id: RULE_ID,
  text: 'The whole text of one standing rule.',
  pinned: false,
  level: 'full',
};

const connectClient = (
  recorder: IUsageRecorder
): Promise<{ client: Client; close: () => Promise<void> }> => {
  const server = buildMcpServer({
    commandBus,
    queryBus,
    runInToolContext: (fn) => fn(),
    onToolInvocation: (tool) => recordToolInvocation(recorder, tool),
    onToolResult: (metering) => recordToolResult(recorder, metering),
    onRememberResult: (metering) => recordRememberResult(recorder, metering),
    readPromotedRule: (id) =>
      Promise.resolve(id === RULE_ID ? promotedRule : null),
    onResourceRead: (metering) => recordResourceRead(recorder, metering),
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  return Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]).then(() => ({
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  }));
};

const flush = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

const recorderSpy = (): {
  recorder: IUsageRecorder;
  events: () => UsageEvent[];
} => {
  const record = vi.fn().mockResolvedValue(undefined);
  return {
    recorder: { record },
    events: () => record.mock.calls.map(([event]) => event as UsageEvent),
  };
};

describe('metering seam — MCP client → usage events', () => {
  it('a session-start build_context yields one mcp_tool_call (with ids) + session_briefing, no double count', async () => {
    const { recorder, events } = recorderSpy();
    const { client, close } = await connectClient(recorder);

    await client.callTool({
      name: 'build_context',
      arguments: { topic: 'billing', briefing: true },
    });
    await flush();
    await close();

    const emitted = events();
    const toolCalls = emitted.filter((e) => e.eventType === 'mcp_tool_call');
    const briefings = emitted.filter((e) => e.eventType === 'session_briefing');

    // Exactly one volume row — the pre-execution emit is suppressed for the
    // result-attributed build_context (no double count).
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]?.metadata).toEqual({
      tool: 'build_context',
      returned: 4, // 2 memories + 1 linked + 1 recent
      returned_ids: ['mem_a', 'mem_b', 'mem_c', 'mem_d'],
      // Scope observability: this harness session has no attached project and
      // the call carries no scopes/hint, so the read is the degraded
      // all-visible one — exactly what the audit needs to see recorded.
      read_mode: 'open',
      returned_by_scope: { user: 4 },
      // The search string travels with the event (owner-approved exception
      // to the content-free posture — it is the caller's own input).
      query: 'billing',
      // The fixture carries no standing rules, and the key is written anyway.
      rules_delivered: [],
    });
    expect(briefings).toHaveLength(1);
    expect(briefings[0]?.metadata).toMatchObject({ returned: 4, empty: false });
  });

  it('a mid-session build_context (no flag) meters the hit but no briefing', async () => {
    const { recorder, events } = recorderSpy();
    const { client, close } = await connectClient(recorder);

    await client.callTool({
      name: 'build_context',
      arguments: { topic: 'billing' },
    });
    await flush();
    await close();

    const kinds = events().map((e) => e.eventType);
    expect(kinds).toContain('mcp_tool_call');
    expect(kinds).not.toContain('session_briefing');
  });

  it('a gated build_context carries the rule gate block on its mcp_tool_call', async () => {
    const ruleGate: RuleGateBlock = {
      mode: 'live',
      provider: 'typesafe',
      model: 'jev',
      latency_ms: 90,
      judge_unavailable: false,
      bands: { hi: 0.7, lo: 0.3 },
      chars_baseline: 120,
      chars_delivered: 40,
      levels: { full: 0, gate: 0, headline: 1 },
      rules: [
        { id: RULE_ID, p: 0.1, level: 'headline', chars: 40, pinned: false },
      ],
    };
    vi.mocked(queryBus.execute).mockResolvedValueOnce({
      ...buildContextOutput,
      rules: [
        {
          id: RULE_ID,
          text: 'The whole text',
          pinned: false,
          level: 'headline',
        },
      ],
      rule_gate: ruleGate,
    });
    const { recorder, events } = recorderSpy();
    const { client, close } = await connectClient(recorder);

    await client.callTool({
      name: 'build_context',
      arguments: { topic: 'deploy' },
    });
    await flush();
    await close();

    const toolCalls = events().filter((e) => e.eventType === 'mcp_tool_call');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]?.metadata).toMatchObject({
      tool: 'build_context',
      rule_gate: ruleGate,
    });
  });

  it("a shadow build_context records every rule whole while its block keeps the judge's levels", async () => {
    const ruleIds = [FIRST_RULE_ID, SECOND_RULE_ID, THIRD_RULE_ID];
    // Shadow mode judges but delivers whole: the rules carry no level, while
    // the block records where the judge would have put one of them.
    const shadowBlock: RuleGateBlock = {
      mode: 'shadow',
      provider: 'typesafe',
      model: 'jev',
      latency_ms: 90,
      judge_unavailable: false,
      bands: { hi: 0.7, lo: 0.3 },
      chars_baseline: 120,
      chars_delivered: 120,
      levels: { full: 2, gate: 0, headline: 1 },
      rules: [
        { id: FIRST_RULE_ID, p: 0.9, level: 'full', chars: 40, pinned: true },
        { id: SECOND_RULE_ID, p: 0.8, level: 'full', chars: 40, pinned: false },
        {
          id: THIRD_RULE_ID,
          p: 0.1,
          level: 'headline',
          chars: 40,
          pinned: false,
        },
      ],
    };
    vi.mocked(queryBus.execute).mockResolvedValueOnce({
      ...buildContextOutput,
      rules: [
        { id: FIRST_RULE_ID, text: 'First rule, whole.', pinned: true },
        { id: SECOND_RULE_ID, text: 'Second rule, whole.', pinned: false },
        { id: THIRD_RULE_ID, text: 'Third rule, whole.', pinned: false },
      ],
      rule_gate: shadowBlock,
    });
    const { recorder, events } = recorderSpy();
    const { client, close } = await connectClient(recorder);

    await client.callTool({
      name: 'build_context',
      arguments: { topic: 'deploy' },
    });
    await flush();
    await close();

    const toolCalls = events().filter((e) => e.eventType === 'mcp_tool_call');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]?.metadata).toMatchObject({
      rules_delivered: ruleIds.map((id) => ({ id, level: 'full' })),
      rule_gate: shadowBlock,
    });
  });

  it('a build_context cut to fit records its rules by headline, pinned ones too', async () => {
    const ruleIds = [FIRST_RULE_ID, SECOND_RULE_ID, THIRD_RULE_ID];
    const wholeText = (name: string): string =>
      `${name}: ${'detail '.repeat(1500)}`;
    // No memories: the fixture's short ids would fail the tool's output
    // schema, and this case reads the result, not just its metering.
    vi.mocked(queryBus.execute).mockResolvedValueOnce({
      memories: [],
      entities: [],
      edges: [],
      linked_memories: [],
      recent: [],
      rules: [
        { id: FIRST_RULE_ID, text: wholeText('PINNED RULE'), pinned: true },
        { id: SECOND_RULE_ID, text: wholeText('FIRST RULE'), pinned: false },
        { id: THIRD_RULE_ID, text: wholeText('SECOND RULE'), pinned: false },
      ],
    });
    const { recorder, events } = recorderSpy();
    const { client, close } = await connectClient(recorder);

    // 8000 is the smallest budget a client can report: three whole rules of
    // about 10,000 characters each cannot fit, so the footer cuts all three.
    const result = await client.callTool({
      name: 'build_context',
      arguments: { topic: 'deploy', max_chars: 8000 },
    });
    await flush();
    await close();

    const texts = (
      result.content as Array<{ type: string; text?: string }>
    ).flatMap((block) =>
      block.type === 'text' && block.text ? [block.text] : []
    );
    const footerBlock = texts.find((text) => text.includes('STANDING RULES'));
    // One `[headline] <id>` per rule line (the cut note names the marker too).
    expect(footerBlock?.match(/\[headline\] rlc_/g)).toHaveLength(3);

    const toolCalls = events().filter((e) => e.eventType === 'mcp_tool_call');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]?.metadata).toMatchObject({
      rules_delivered: ruleIds.map((id) => ({ id, level: 'headline' })),
    });
  });

  it('a one-rule resource read yields one mcp_tool_call with the rule id, no double count', async () => {
    const { recorder, events } = recorderSpy();
    const { client, close } = await connectClient(recorder);
    const missing = ruleCandidateIdSchema.parse(
      'rlc_ffffffffffffffff.0123456789'
    );

    await client.readResource({ uri: `zm://rules/${RULE_ID}` });
    await expect(
      client.readResource({ uri: `zm://rules/${missing}` })
    ).rejects.toThrow(/not found/i);
    await flush();
    await close();

    // One row per read: the pre-execution emit is suppressed for the
    // result-attributed resource:rule, so the daily fetch count is honest.
    const toolCalls = events().filter((e) => e.eventType === 'mcp_tool_call');
    expect(toolCalls.map((e) => e.metadata)).toEqual([
      { tool: 'resource:rule', rule_id: RULE_ID, found: true },
      { tool: 'resource:rule', rule_id: missing, found: false },
    ]);
  });

  it('recall attributes the surfaced mem ids on a single mcp_tool_call', async () => {
    const { recorder, events } = recorderSpy();
    const { client, close } = await connectClient(recorder);

    await client.callTool({
      name: 'recall',
      arguments: { query: 'billing' },
    });
    await flush();
    await close();

    const toolCalls = events().filter((e) => e.eventType === 'mcp_tool_call');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]?.metadata).toEqual({
      tool: 'recall',
      returned: 1,
      returned_ids: ['mem_r1'],
      read_mode: 'open',
      returned_by_scope: { user: 1 },
      query: 'billing',
    });
  });

  it('remember emits one mcp_tool_call carrying similar_ids, no double count', async () => {
    const { recorder, events } = recorderSpy();
    vi.mocked(commandBus.execute).mockResolvedValueOnce({
      memory_id: 'mem_new',
      similar_existing: [
        {
          id: 'mem_old1',
          kind: 'gotcha',
          age_days: 2,
          similarity: 0.9,
          content: 'x',
        },
        {
          id: 'mem_old2',
          kind: 'fact',
          age_days: 5,
          similarity: 0.89,
          content: 'y',
        },
      ],
      hint: 'declare a supersede if this replaces one',
    });
    const { client, close } = await connectClient(recorder);

    await client.callTool({
      name: 'remember',
      arguments: { content: 'a fact' },
    });
    await flush();
    await close();

    const toolCalls = events().filter((e) => e.eventType === 'mcp_tool_call');
    // Exactly one row — the pre-execution emit is suppressed for the
    // result-attributed remember (no double count).
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]?.metadata).toEqual({
      tool: 'remember',
      similar_ids: ['mem_old1', 'mem_old2'],
    });
  });

  it('remember without candidates emits a bare {tool} row', async () => {
    const { recorder, events } = recorderSpy();
    vi.mocked(commandBus.execute).mockResolvedValueOnce({
      memory_id: 'mem_new',
    });
    const { client, close } = await connectClient(recorder);

    await client.callTool({
      name: 'remember',
      arguments: { content: 'a fact' },
    });
    await flush();
    await close();

    const toolCalls = events().filter((e) => e.eventType === 'mcp_tool_call');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]?.metadata).toEqual({ tool: 'remember' });
  });
});
