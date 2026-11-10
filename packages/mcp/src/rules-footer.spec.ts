import { ruleCandidateIdSchema } from '@workspace/contracts';
import { describe, expect, it } from 'vitest';

import {
  renderRulesFooter,
  rulesByHeadline,
  rulesDeliveredOf,
} from './rules-footer.js';

const id = (n: number) =>
  ruleCandidateIdSchema.parse(
    `rlc_${String(n).repeat(16)}.${String(n).repeat(10)}`
  );

describe('renderRulesFooter', () => {
  it('renders full, gate and headline levels and points at the one-rule resource', () => {
    const footer = renderRulesFooter([
      {
        id: ruleCandidateIdSchema.parse('rlc_0000000000000000.0000000000'),
        text: 'PINNED. Whole text.',
        pinned: true,
        level: 'full',
      },
      {
        id: ruleCandidateIdSchema.parse('rlc_1111111111111111.1111111111'),
        text: 'GATED',
        pinned: false,
        level: 'gate',
        applies_when: 'tasks that deploy',
      },
      {
        id: ruleCandidateIdSchema.parse('rlc_2222222222222222.2222222222'),
        text: 'NAMED ONLY',
        pinned: false,
        level: 'headline',
      },
    ]);
    expect(footer).toContain('1. [pinned] PINNED. Whole text.\n');
    expect(footer).not.toContain('rlc_0000000000000000.0000000000');
    expect(footer).toContain(
      '2. GATED — applies when: tasks that deploy [gate] rlc_1111111111111111.1111111111'
    );
    expect(footer).toContain(
      '3. NAMED ONLY [headline] rlc_2222222222222222.2222222222'
    );
    expect(footer).toContain('zm://rules/<id>');
    expect(footer).toContain('2 rule(s)');
    expect(footer).toContain('may not bind this task');
  });
  it('names a gate rule with no condition without an empty one', () => {
    const footer = renderRulesFooter([
      {
        id: ruleCandidateIdSchema.parse('rlc_1111111111111111.1111111111'),
        text: 'GATED',
        pinned: false,
        level: 'gate',
      },
    ]);
    expect(footer).toContain('1. GATED [gate] rlc_1111111111111111.1111111111');
    expect(footer).not.toContain('applies when');
  });
  it('renders legacy rules (no level) whole with no footer note', () => {
    const footer = renderRulesFooter([{ text: 'WHOLE. Text.', pinned: false }]);
    expect(footer).toContain('1. WHOLE. Text.');
    expect(footer).not.toContain('zm://rules/<id>');
  });
});

describe('rulesByHeadline', () => {
  it('shows the chosen side by headline, keeping each id, and leaves the other side whole', () => {
    const whole =
      'ONE-LINE COMMITS (every project): the subject names the goal. More detail follows here.';
    const rules = [
      { id: id(1), text: whole, pinned: false, level: 'full' as const },
      {
        id: id(2),
        text: 'DEPLOY CHECKS FOR EVERY RELEASE: smoke first',
        pinned: false,
        level: 'gate' as const,
        applies_when: 'tasks that deploy',
      },
      { id: id(3), text: whole, pinned: true },
      { text: whole, pinned: false },
    ];

    const shown = rulesByHeadline(rules, false);

    expect(shown[0]).toEqual({
      id: id(1),
      text: 'ONE-LINE COMMITS (every project)',
      pinned: false,
      level: 'headline',
    });
    // A gate line already is the headline: its text is not cut again, and its
    // condition goes with the gate line.
    expect(shown[1]).toEqual({
      id: id(2),
      text: 'DEPLOY CHECKS FOR EVERY RELEASE: smoke first',
      pinned: false,
      level: 'headline',
    });
    expect(shown[2]).toBe(rules[2]);
    // With no id there is no way back to the text, so it stays whole.
    expect(shown[3]).toBe(rules[3]);
  });
});

describe('rulesDeliveredOf', () => {
  it('records each rule with an id at its level, whole when it has none', () => {
    expect(
      rulesDeliveredOf([
        { id: id(1), text: 'A', pinned: true, level: 'full' },
        {
          id: id(2),
          text: 'B',
          pinned: false,
          level: 'gate',
          applies_when: 'deploys',
        },
        { id: id(3), text: 'C', pinned: false, level: 'headline' },
        // Unjudged: shadow mode, an unavailable judge, an ungated call.
        { id: id(4), text: 'D', pinned: false },
        // No id: it cannot be fetched, so it is not recorded.
        { text: 'E', pinned: false },
      ])
    ).toEqual([
      { id: id(1), level: 'full' },
      { id: id(2), level: 'gate' },
      { id: id(3), level: 'headline' },
      { id: id(4), level: 'full' },
    ]);
  });

  it('carries ids and levels only', () => {
    const delivered = rulesDeliveredOf([
      {
        id: id(1),
        text: 'SECRET WORDING OF THE RULE',
        pinned: true,
        level: 'gate',
        applies_when: 'SECRET CONDITION',
      },
      { id: id(2), text: 'ANOTHER WORDING', pinned: false },
    ]);

    expect(delivered).toHaveLength(2);
    for (const entry of delivered) {
      expect(Object.keys(entry).sort()).toEqual(['id', 'level']);
    }
    expect(JSON.stringify(delivered)).not.toContain('SECRET');
    expect(JSON.stringify(delivered)).not.toContain('WORDING');
  });

  it('is empty when no rule has an id', () => {
    expect(rulesDeliveredOf([{ text: 'E', pinned: false }])).toEqual([]);
  });

  it('follows the fitting, pinned rules too', () => {
    const rules = [
      {
        id: id(1),
        text: 'ONE: whole text one.',
        pinned: false,
        level: 'full' as const,
      },
      { id: id(2), text: 'TWO: whole text two.', pinned: true },
      {
        id: id(3),
        text: 'THREE',
        pinned: false,
        level: 'gate' as const,
        applies_when: 'deploys',
      },
      { text: 'NO ID: stays whole', pinned: false },
    ];

    const unpinnedCut = rulesByHeadline(rules, false);
    expect(rulesDeliveredOf(unpinnedCut)).toEqual([
      { id: id(1), level: 'headline' },
      { id: id(2), level: 'full' },
      { id: id(3), level: 'headline' },
    ]);

    const allCut = rulesByHeadline(unpinnedCut, true);
    expect(rulesDeliveredOf(allCut)).toEqual([
      { id: id(1), level: 'headline' },
      { id: id(2), level: 'headline' },
      { id: id(3), level: 'headline' },
    ]);
  });
});
