import { describe, expect, it } from 'vitest';
import type { TestPlan } from '@shared/thinkingTest';
import { createContextReview, validatePreview, validOmitStarts } from './contextReview';

const plan: TestPlan = {
  id: 'test', assessment: 'contextual', mode: 'prompt', prompts: ['first', 'second'],
  contexts: [
    { messages: [{ role: 'user', text: 'older' }, { role: 'assistant', text: 'newer' }], outcome: 'one' },
    { messages: [{ role: 'user', text: 'other' }], outcome: 'two' },
  ],
  setting: { provider: 'test', model: 'test', effort: 'none' }, alternatives: [],
  sampled: [], eligibleTurns: 2, replayableTurns: 2, clickhouseTurns: 0, skipped: [], estimatedCostUsd: 0, expiresAt: '',
};
const prepared: TestPlan = {
  ...plan, contexts: plan.contexts!.map(c => ({ ...c, outcome: '' })),
  checks: [{ status: 'tools', criteria: 'requires action' }, { status: 'ready', criteria: 'explain' }],
};

describe('contextual review', () => {
  it('rejects outdated, incomplete, unmasked and wrong-stage previews', () => {
    expect(validatePreview(plan, false)).toBe(plan);
    expect(validatePreview(prepared, true)).toBe(prepared);
    expect(() => validatePreview({ ...plan, assessment: undefined }, false)).toThrow();
    expect(() => validatePreview({ ...plan, contexts: [] }, false)).toThrow();
    expect(() => validatePreview({ ...plan, prompts: ['first', 'somebody@example.invalid'] }, false)).toThrow();
    expect(() => validatePreview(plan, true)).toThrow();
    expect(() => validatePreview(prepared, false)).toThrow();
    expect(() => validatePreview({ ...prepared, checks: [] }, true)).toThrow();
  });

  it('sends only approved indexes, allows only user-start cut points, and resets approval on window or plan changes', () => {
    expect(validOmitStarts(plan.contexts![0]!.messages)).toEqual([0, 2]);
    const review = createContextReview(plan);
    expect(review.selections()).toEqual([]);
    review.accept(1, true);
    review.accept(0, true);
    review.omit(0, 1);
    expect(review.selections()).toEqual([{ index: 0, start: 0 }, { index: 1, start: 0 }]);
    review.omit(0, 2);
    expect(review.selections()).toEqual([{ index: 1, start: 0 }]);
    review.accept(0, true);
    review.accept(1, false);
    expect(review.selections()).toEqual([{ index: 0, start: 2 }]);
    expect(createContextReview(plan).selections()).toEqual([]);
    expect(review.options()).toBeUndefined();
  });

  it('requires confirmed, nonempty ready criteria, preserves exclusions and masks edits', () => {
    const review = createContextReview(prepared);
    expect(review.options()).toBeUndefined();
    review.edit(0, 'override');
    review.setConfirmed(true);
    expect(review.options()).toEqual({ criteria: ['requires action', 'explain'], save: false });
    review.edit(1, ' ');
    expect(review.confirmed()).toBe(false);
    expect(review.valid()).toBe(false);
    review.edit(1, 'check name@example.invalid');
    review.setConfirmed(true);
    review.setSave(true);
    expect(review.options()).toEqual({ criteria: ['requires action', 'check •••@example.invalid'], save: true });
    expect(createContextReview({ ...prepared, checks: [{ status: 'error', criteria: '' }] }).valid()).toBe(false);
  });

  it('reuses frozen checks by default and only offers a new revision for changes', () => {
    const review = createContextReview(prepared, true);
    review.setConfirmed(true);
    expect(review.canSave()).toBe(false);
    expect(review.options()).toEqual({ criteria: ['requires action', 'explain'], save: false });
    review.edit(1, 'improved');
    expect(review.options()).toBeUndefined();
    expect(review.canSave()).toBe(true);
    expect(review.save()).toBe(false);
    review.setSave(true);
    review.setConfirmed(true);
    expect(review.options()?.save).toBe(true);
    review.edit(1, 'explain');
    expect(review.save()).toBe(false);
    expect(review.canSave()).toBe(false);
    expect(prepared.checks?.[1]?.criteria).toBe('explain');
  });
});
