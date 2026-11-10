import { setLlmGateway, type LlmToolCallRequest } from '@workspace/llm';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AppliesWhenDraftError,
  AppliesWhenDrafter,
  DeterministicAppliesWhenDrafter,
  appliesWhenDrafterFromEnv,
  type IAppliesWhenDrafter,
} from './applies-when.drafter.js';

const RULE = 'Keep migrations forward-only. Never edit an applied one.';

/** Installs a gateway whose tool call answers with `input`. */
const answering = (input: unknown) => {
  const callTool = vi.fn().mockResolvedValue({
    input,
    model: 'a-model',
    inputTokens: 80,
    outputTokens: 12,
    ranOnCallerKey: false,
  });
  setLlmGateway({ callTool, searchWeb: vi.fn() });
  return callTool;
};

const OWNER = 'usr_000000000000000a.0000000000';

describe('AppliesWhenDrafter', () => {
  it('returns the drafted condition and the model that wrote it', async () => {
    answering({ applies_when: '  any task that changes migrations\n' });

    const draft = await new AppliesWhenDrafter().draft(RULE);

    expect(draft).toEqual({
      applies_when: 'any task that changes migrations',
      model: 'a-model',
      inputTokens: 80,
      outputTokens: 12,
      ranOnCallerKey: false,
    });
  });

  it("meters the call as rule distillation on the owner's account when one is named", async () => {
    const callTool = answering({ applies_when: 'any task that migrates' });

    await new AppliesWhenDrafter().draft(RULE, OWNER);
    await new AppliesWhenDrafter().draft(RULE);

    const [owned, unowned] = callTool.mock.calls.map(
      (call) => call[0] as LlmToolCallRequest
    );
    expect(owned).toMatchObject({
      purpose: 'rule_distiller',
      subjectId: OWNER,
    });
    expect(unowned).toMatchObject({ purpose: 'rule_distiller' });
    expect(unowned).not.toHaveProperty('subjectId');
  });

  it('never answers without a condition: a rule binding every task says so', async () => {
    answering({ applies_when: null });
    await expect(new AppliesWhenDrafter().draft(RULE)).rejects.toBeInstanceOf(
      AppliesWhenDraftError
    );

    answering({ applies_when: '   ' });
    await expect(new AppliesWhenDrafter().draft(RULE)).rejects.toBeInstanceOf(
      AppliesWhenDraftError
    );
  });

  it('rejects a condition longer than 400 characters', async () => {
    answering({ applies_when: 'x'.repeat(401) });

    await expect(new AppliesWhenDrafter().draft(RULE)).rejects.toThrow();
  });
});

/** Installs a gateway that fails any call: the deterministic path must not make one. */
const unreachable = () => {
  const callTool = vi.fn().mockRejectedValue(new Error('gateway reached'));
  setLlmGateway({ callTool, searchWeb: vi.fn() });
  return callTool;
};

describe('DeterministicAppliesWhenDrafter', () => {
  it("states the rule's first non-empty line as the condition, at no token cost", async () => {
    const callTool = unreachable();

    // Called through the port, as the detector does, which names its owner.
    const drafter: IAppliesWhenDrafter = new DeterministicAppliesWhenDrafter();

    const draft = await drafter.draft(
      '\n  \n  Keep migrations forward-only.  \nNever edit an applied one.\n',
      OWNER
    );

    expect(draft).toEqual({
      applies_when: 'any task the rule covers: Keep migrations forward-only.',
      model: 'deterministic',
      inputTokens: 0,
      outputTokens: 0,
      ranOnCallerKey: false,
    });
    expect(callTool).not.toHaveBeenCalled();
  });

  it('keeps a long one-line rule inside the 400-character condition limit', async () => {
    const draft = await new DeterministicAppliesWhenDrafter().draft(
      'x'.repeat(500)
    );

    expect(draft.applies_when).toBe(
      `any task the rule covers: ${'x'.repeat(200)}`
    );
    expect(draft.applies_when.length).toBeLessThanOrEqual(400);
  });
});

describe('appliesWhenDrafterFromEnv', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is the deterministic drafter under ZM_EXTRACTOR=deterministic', () => {
    vi.stubEnv('ZM_EXTRACTOR', 'deterministic');

    expect(appliesWhenDrafterFromEnv()).toBeInstanceOf(
      DeterministicAppliesWhenDrafter
    );
  });

  it('is the model-backed drafter otherwise', () => {
    vi.stubEnv('ZM_EXTRACTOR', '');

    expect(appliesWhenDrafterFromEnv()).toBeInstanceOf(AppliesWhenDrafter);
  });
});
