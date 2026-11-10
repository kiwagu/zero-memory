import { afterEach, describe, expect, it, vi } from 'vitest';

import { NoModelKeyError, setLlmGateway } from '@workspace/llm';

import {
  AppliesWhenDraftError,
  type AppliesWhenDrafter,
} from './applies-when.drafter.js';
import { RuleCandidateDetector } from './rule-candidate-detector.js';
import { RuleDistiller } from './rule-distiller.js';

const OWNER = 'usr_000000000000000a.0000000000';
const MEMORY = 'mem_0000000000000001.0000000000';

/**
 * Minimal chainable fake of the service-role Supabase client covering exactly
 * the calls promoteOnDemand makes: a memories select→eq→maybeSingle, a
 * rule_candidates status probe (select→eq→maybeSingle, no prior candidacy by
 * default), a rule_candidates upsert, and the usage_events / audit_log
 * inserts. `upserts` captures the candidacy row, `inserts` every other write;
 * `existing` seeds the status probe.
 */
function fakeClient(
  memory: Record<string, unknown> | null,
  existing: Record<string, unknown> | null = null
) {
  const upserts: Array<{ row: Record<string, unknown>; opts: unknown }> = [];
  const inserts: Array<{ table: string; row: Record<string, unknown> }> = [];
  const client = {
    from(table: string) {
      if (table === 'memories') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () => Promise.resolve({ data: memory, error: null }),
            }),
          }),
        };
      }
      if (table === 'rule_candidates') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({ data: existing, error: null }),
            }),
          }),
          upsert: (row: Record<string, unknown>, opts: unknown) => {
            upserts.push({ row, opts });
            return Promise.resolve({ error: null });
          },
        };
      }
      return {
        insert: (row: Record<string, unknown>) => {
          inserts.push({ table, row });
          return Promise.resolve({ error: null });
        },
      };
    },
  };
  return { client, upserts, inserts };
}

const distillerReturning = (
  ruleText: string,
  appliesWhen: string | null = null
): RuleDistiller =>
  ({
    distill: vi.fn().mockResolvedValue({
      verdict: {
        rule: true,
        rule_text: ruleText,
        applies_when: appliesWhen,
        confidence: 0.9,
        rationale: 'because',
        scope_suggestions: [],
      },
      model: 'a-model',
      inputTokens: 120,
      outputTokens: 30,
      ranOnCallerKey: false,
    }),
  }) as unknown as RuleDistiller;

/** A drafter that writes this condition for any rule. */
const DRAFTED = 'any task that drafts a condition';
const drafterReturning = (): AppliesWhenDrafter =>
  ({
    draft: vi.fn().mockResolvedValue({
      applies_when: DRAFTED,
      model: 'drafter-model',
      inputTokens: 40,
      outputTokens: 8,
      ranOnCallerKey: false,
    }),
  }) as unknown as AppliesWhenDrafter;

const make = (
  memory: Record<string, unknown> | null,
  distillText = 'distilled rule',
  existing: Record<string, unknown> | null = null,
  distillAppliesWhen: string | null = null
) => {
  const { client, upserts, inserts } = fakeClient(memory, existing);
  const distiller = distillerReturning(distillText, distillAppliesWhen);
  const drafter = drafterReturning();
  const detector = new RuleCandidateDetector(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client as any,
    distiller,
    undefined,
    drafter
  );
  return { detector, upserts, inserts, distiller, drafter };
};

const metered = (inserts: Array<{ table: string }>) =>
  inserts.filter((insert) => insert.table === 'usage_events');

const personalMemory = {
  id: MEMORY,
  kind: 'preference',
  scope: 'user.usr_000000000000000a_0000000000',
  content: 'the raw memory content',
  owner_id: OWNER,
  invalidated_at: null,
};

describe('RuleCandidateDetector.promoteOnDemand', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('promotes a personal-scope memory to a General (user-layer) rule, distilling text', async () => {
    const { detector, upserts, distiller } = make(personalMemory);

    const out = await detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
    });

    expect(out).toMatchObject({
      memory_id: MEMORY,
      rule_text: 'distilled rule',
      target_layer: 'user',
      applies_scope: null,
      status: 'promoted',
    });
    expect(distiller.distill).toHaveBeenCalledOnce();
    const { row, opts } = upserts[0]!;
    expect(row).toMatchObject({
      memory_id: MEMORY,
      status: 'promoted',
      resolution: 'promoted',
      resolved_by: OWNER,
      target_layer: 'user',
      applies_scope: null,
      rule_text: 'distilled rule',
    });
    expect(opts).toEqual({ onConflict: 'memory_id' });
  });

  it("meters the distiller's tokens on the owner's ledger", async () => {
    const { detector, inserts } = make(
      personalMemory,
      'distilled rule',
      null,
      'git tasks'
    );

    await detector.promoteOnDemand({ memoryId: MEMORY, ownerId: OWNER });

    // The on-demand distill spends tokens on the owner's behalf, so it lands
    // on their allowance under its own purpose, like the incubator run.
    expect(metered(inserts)).toHaveLength(1);
    expect(metered(inserts)[0]).toMatchObject({
      row: {
        user_id: OWNER,
        quantity: 150,
        metadata: { purpose: 'rule_distiller' },
      },
    });
  });

  it('addresses a PROJECT rule when applies_scope is given', async () => {
    const { detector, upserts } = make(personalMemory);

    const out = await detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
      appliesScope: 'proj.usr_000000000000000a_0000000000.zero_memory',
    });

    expect(out.target_layer).toBe('project');
    expect(out.applies_scope).toBe(
      'proj.usr_000000000000000a_0000000000.zero_memory'
    );
    expect(upserts[0]!.row.target_layer).toBe('project');
  });

  it('uses an explicit rule_text and condition without calling or metering a model', async () => {
    const { detector, upserts, inserts, distiller, drafter } =
      make(personalMemory);

    const out = await detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
      ruleText: '  always run the e2e suite before review  ',
      appliesWhen: 'any task that asks for a review',
    });

    expect(distiller.distill).not.toHaveBeenCalled();
    expect(drafter.draft).not.toHaveBeenCalled();
    expect(metered(inserts)).toEqual([]);
    expect(out.rule_text).toBe('always run the e2e suite before review');
    expect(upserts[0]!.row.rule_text).toBe(
      'always run the e2e suite before review'
    );
  });

  it('stores the applies_when the caller gives', async () => {
    const { detector, upserts } = make(personalMemory);

    await detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
      ruleText: 'never edit an applied migration',
      appliesWhen: 'tasks that touch supabase/migrations',
    });

    expect(upserts[0]!.row.applies_when).toBe(
      'tasks that touch supabase/migrations'
    );
  });

  it("stores the distiller's applies_when unless the caller gives one", async () => {
    const distilled = make(personalMemory, 'distilled rule', null, 'git tasks');
    await distilled.detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
    });
    expect(distilled.upserts[0]!.row.applies_when).toBe('git tasks');

    const named = make(personalMemory, 'distilled rule', null, 'git tasks');
    await named.detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
      appliesWhen: 'tasks that touch supabase/migrations',
    });
    expect(named.upserts[0]!.row.applies_when).toBe(
      'tasks that touch supabase/migrations'
    );
  });

  it('drafts the condition of an explicit rule_text given without one, and meters the draft', async () => {
    const { detector, upserts, inserts, distiller, drafter } =
      make(personalMemory);

    const out = await detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
      ruleText: 'always squash',
    });

    expect(distiller.distill).not.toHaveBeenCalled();
    expect(drafter.draft).toHaveBeenCalledWith('always squash', OWNER);
    expect(upserts[0]!.row).toMatchObject({ applies_when: DRAFTED });
    expect(out.applies_when).toBe(DRAFTED);
    expect(metered(inserts)).toEqual([
      expect.objectContaining({
        row: expect.objectContaining({
          user_id: OWNER,
          quantity: 48,
          metadata: expect.objectContaining({
            purpose: 'rule_distiller',
            model: 'drafter-model',
          }),
        }),
      }),
    ]);
  });

  it('drafts the condition without a model on a stack run with ZM_EXTRACTOR=deterministic', async () => {
    vi.stubEnv('ZM_EXTRACTOR', 'deterministic');
    const callTool = vi.fn().mockRejectedValue(new Error('gateway reached'));
    setLlmGateway({ callTool, searchWeb: vi.fn() });
    const { client, upserts, inserts } = fakeClient(personalMemory);
    // No drafter argument: the detector picks its own, as every caller does.
    const detector = new RuleCandidateDetector(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client as any,
      distillerReturning('unused')
    );

    const out = await detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
      ruleText: 'always squash\nbefore merging',
    });

    const condition = 'any task the rule covers: always squash';
    expect(out.status).toBe('promoted');
    expect(out.applies_when).toBe(condition);
    expect(upserts[0]!.row).toMatchObject({ applies_when: condition });
    expect(callTool).not.toHaveBeenCalled();
    expect(metered(inserts)).toEqual([
      expect.objectContaining({
        row: expect.objectContaining({
          quantity: 0,
          metadata: expect.objectContaining({
            purpose: 'rule_distiller',
            model: 'deterministic',
          }),
        }),
      }),
    ]);
  });

  it('still promotes on an instance with no model key, leaving the condition for the owner', async () => {
    const { detector, upserts, inserts, drafter } = make(personalMemory);
    vi.mocked(drafter.draft).mockRejectedValue(new NoModelKeyError());

    const out = await detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
      ruleText: 'always squash',
    });

    expect(out.status).toBe('promoted');
    expect(upserts[0]!.row).toMatchObject({ applies_when: null });
    expect(metered(inserts)).toEqual([]);
  });

  it.each([
    [
      'a malformed draft',
      new AppliesWhenDraftError('the model wrote no condition'),
    ],
    // What the model adapter raises when the output fails its schema.
    [
      'output the adapter could not parse',
      new Error(
        'rule_distiller: the model returned no record_applies_when object.'
      ),
    ],
    ['a provider outage', new Error('503 Service Unavailable')],
  ])(
    'fails the promotion on %s instead of storing no condition',
    async (_, failure) => {
      const { detector, upserts, drafter } = make(personalMemory);
      vi.mocked(drafter.draft).mockRejectedValue(failure);

      await expect(
        detector.promoteOnDemand({
          memoryId: MEMORY,
          ownerId: OWNER,
          ruleText: 'always squash',
        })
      ).rejects.toBe(failure);
      expect(upserts).toEqual([]);
    }
  );

  it('keeps a drafted condition when its metering cannot be written', async () => {
    const { client, upserts } = fakeClient(personalMemory);
    const ledgerDown = {
      from: (table: string) =>
        table === 'usage_events'
          ? {
              insert: () => {
                throw new Error('ledger down');
              },
            }
          : client.from(table),
    };
    const detector = new RuleCandidateDetector(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ledgerDown as any,
      distillerReturning('unused'),
      undefined,
      drafterReturning()
    );

    await detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
      ruleText: 'always squash',
    });

    expect(upserts[0]!.row).toMatchObject({ applies_when: DRAFTED });
  });

  it('drafts a condition when the distiller leaves the rule without one', async () => {
    const { detector, upserts, drafter } = make(personalMemory);

    await detector.promoteOnDemand({ memoryId: MEMORY, ownerId: OWNER });

    expect(drafter.draft).toHaveBeenCalledWith('distilled rule', OWNER);
    expect(upserts[0]!.row).toMatchObject({ applies_when: DRAFTED });
  });

  it('keeps a stored applies_when on a text-only re-promote; a fresh distillation replaces it', async () => {
    const stored = {
      status: 'promoted',
      target_layer: 'user',
      applies_scope: null,
      applies_when: 'tasks that touch supabase/migrations',
    };

    const textOnly = make(personalMemory, 'unused', stored);
    const kept = await textOnly.detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
      ruleText: 'never edit an applied migration, write a new one',
    });
    expect(textOnly.upserts[0]!.row.applies_when).toBe(
      'tasks that touch supabase/migrations'
    );
    // The reply reports the condition the rule now carries, not the input.
    expect(kept.applies_when).toBe('tasks that touch supabase/migrations');
    expect(textOnly.drafter.draft).not.toHaveBeenCalled();

    const redistilled = make(personalMemory, 'distilled', stored, 'git tasks');
    await redistilled.detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
    });
    expect(redistilled.upserts[0]!.row.applies_when).toBe('git tasks');
  });

  it('trims applies_when, and drafts one where the distiller left it blank', async () => {
    const explicit = make(personalMemory);
    await explicit.detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
      ruleText: 'always squash',
      appliesWhen: '  tasks that land a branch  ',
    });
    const blank = make(personalMemory, 'distilled rule', null, '   ');
    await blank.detector.promoteOnDemand({ memoryId: MEMORY, ownerId: OWNER });

    expect([
      explicit.upserts[0]!.row.applies_when,
      blank.upserts[0]!.row.applies_when,
    ]).toEqual(['tasks that land a branch', DRAFTED]);
  });

  it('refuses an applies_when that carries a secret', async () => {
    const { detector, upserts } = make(personalMemory);

    await expect(
      detector.promoteOnDemand({
        memoryId: MEMORY,
        ownerId: OWNER,
        ruleText: 'always squash',
        appliesWhen: 'tasks on postgres://admin:hunter2@db.internal:5432/app',
      })
    ).rejects.toThrow(/applies_when/);
    expect(upserts).toEqual([]);
  });

  it('refuses a memory the caller does not own', async () => {
    const { detector } = make({ ...personalMemory, owner_id: 'usr_other' });
    await expect(
      detector.promoteOnDemand({ memoryId: MEMORY, ownerId: OWNER })
    ).rejects.toThrow(/not found or not owned/);
  });

  it('refuses to revive a dismissed candidacy without force', async () => {
    const { detector, upserts } = make(personalMemory, 'unused', {
      status: 'dismissed',
    });

    // The owner turned this rule down on purpose; promoting it again takes
    // an explicit override.
    await expect(
      detector.promoteOnDemand({
        memoryId: MEMORY,
        ownerId: OWNER,
        ruleText: 'x',
      })
    ).rejects.toThrow(/dismissed/);
    expect(upserts).toEqual([]);
  });

  it('promotes a dismissed candidacy when force is set', async () => {
    const { detector, upserts } = make(personalMemory, 'unused', {
      status: 'dismissed',
    });

    const out = await detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
      ruleText: 'x',
      force: true,
    });

    expect(out.status).toBe('promoted');
    expect(upserts).toHaveLength(1);
  });

  it('refuses an invalidated memory', async () => {
    const { detector } = make({
      ...personalMemory,
      invalidated_at: new Date().toISOString(),
    });
    await expect(
      detector.promoteOnDemand({ memoryId: MEMORY, ownerId: OWNER })
    ).rejects.toThrow(/invalidated/);
  });

  it('refuses a superseded memory by naming the successor its rule follows', async () => {
    const successor = 'mem_0000000000000002.0000000000';
    const { detector } = make({
      ...personalMemory,
      invalidated_at: new Date().toISOString(),
      superseded_by: successor,
    });
    await expect(
      detector.promoteOnDemand({ memoryId: MEMORY, ownerId: OWNER })
    ).rejects.toThrow(
      new RegExp(`superseded by ${successor}.*promote_rule on ${successor}`)
    );
  });

  it('keeps the address of a live or revoked rule when re-promoted without one', async () => {
    for (const status of ['promoted', 'revoked']) {
      // A rule carried from a project memory to a personal one keeps the
      // project it was delivered to; setting its text again must not undo it.
      const { detector, upserts } = make(personalMemory, 'unused', {
        status,
        target_layer: 'project',
        applies_scope: 'proj.usr_000000000000000a_0000000000.zero_memory',
      });

      const out = await detector.promoteOnDemand({
        memoryId: MEMORY,
        ownerId: OWNER,
        ruleText: 'the corrected text',
        force: true,
      });

      expect(out).toMatchObject({
        target_layer: 'project',
        applies_scope: 'proj.usr_000000000000000a_0000000000.zero_memory',
      });
      expect(upserts[0]!.row).toMatchObject({
        target_layer: 'project',
        applies_scope: 'proj.usr_000000000000000a_0000000000.zero_memory',
        rule_text: 'the corrected text',
      });
    }
  });

  it('a named address wins, and a mere proposal is addressed afresh', async () => {
    const named = make(personalMemory, 'unused', {
      status: 'promoted',
      target_layer: 'project',
      applies_scope: 'proj.usr_000000000000000a_0000000000.old',
    });
    const renamed = await named.detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
      ruleText: 'text',
      appliesScope: 'proj.usr_000000000000000a_0000000000.new',
    });
    expect(renamed.applies_scope).toBe(
      'proj.usr_000000000000000a_0000000000.new'
    );

    const proposal = make(personalMemory, 'unused', {
      status: 'pending',
      target_layer: 'project',
      applies_scope: 'proj.usr_000000000000000a_0000000000.old',
    });
    const fresh = await proposal.detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
      ruleText: 'text',
    });
    expect(fresh).toMatchObject({ target_layer: 'user', applies_scope: null });
  });

  it('makes a revoked rule live again: the revoke and the review flag are cleared', async () => {
    const { detector, upserts } = make(personalMemory);

    await detector.promoteOnDemand({
      memoryId: MEMORY,
      ownerId: OWNER,
      ruleText: 'always squash',
      force: true,
    });

    // A promoted row with a revoke is never delivered, so the upsert must
    // clear it in the same statement that sets the status.
    expect(upserts[0]!.row).toMatchObject({
      status: 'promoted',
      revoked_at: null,
      revoke_reason: null,
      text_review_since: null,
    });
  });
});
