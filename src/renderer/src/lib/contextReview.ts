import { createSignal } from 'solid-js';
import { maskEmails } from '@shared/privacy';
import type { ContextMessage, ContextSelection, ContextStart, TestPlan } from '@shared/thinkingTest';

/** Cut points that leave either no prior messages or a conversation starting with a user message. */
export function validOmitStarts(messages: ContextMessage[]) {
  return [...messages.flatMap((m, i) => m.role === 'user' ? [i] : []), messages.length];
}

export function validatePreview(plan: TestPlan, prepared: boolean) {
  const count = plan.prompts?.length;
  if (plan.mode !== 'prompt' || plan.assessment !== 'contextual' || count === undefined
    || plan.contexts?.length !== count || (prepared ? plan.checks?.length !== count : plan.checks !== undefined)
    || plan.prompts?.some(text => !text.trim() || maskEmails(text) !== text)
    || plan.checks?.some(c => maskEmails(c.criteria) !== c.criteria)
    || plan.contexts.some(c => (!prepared && (!c.outcome.trim() || maskEmails(c.outcome) !== c.outcome))
      || c.messages.some(m => maskEmails(m.text) !== m.text))) {
    throw new Error('Incomplete contextual preview. Update the connected Spillway instance and try again.');
  }
  return plan;
}

/** One review per plan. Changing a window invalidates its reference approval. */
export function createContextReview(plan: TestPlan, restored = false) {
  const [windows, setWindows] = createSignal((plan.contexts ?? []).map(() => ({ start: 0, accepted: false })));
  const [criteria, setCriteria] = createSignal((plan.checks ?? []).map(c => c.criteria));
  const [confirmed, setConfirmed] = createSignal(false);
  const [save, setSave] = createSignal(false);
  const selections = (): ContextSelection[] => windows().flatMap(({ accepted, start }, index) => accepted ? [{ index, start }] : []);
  const ready = () => plan.checks?.filter(c => c.status === 'ready').length ?? 0;
  const valid = () => ready() > 0 && plan.checks!.every((c, i) => c.status !== 'ready' || criteria()[i]?.trim());
  const changed = () => criteria().some((text, i) => text !== plan.checks?.[i]?.criteria);
  const canSave = () => !restored || changed();
  const options = (): ContextStart | undefined => valid() && confirmed() ? { criteria: criteria(), save: canSave() && save() } : undefined;
  return {
    windows, selections, criteria, ready, confirmed, setConfirmed, save, setSave, valid, options, canSave,
    omit(index: number, start: number) {
      const messages = plan.contexts?.[index]?.messages;
      if (!messages || !validOmitStarts(messages).includes(start)) return;
      setWindows(rows => rows.with(index, { start, accepted: false }));
    },
    accept(index: number, accepted: boolean) {
      setWindows(rows => rows.with(index, { start: rows[index]!.start, accepted }));
    },
    edit(index: number, text: string) {
      if (plan.checks?.[index]?.status !== 'ready') return;
      setCriteria(rows => rows.with(index, maskEmails(text)));
      setConfirmed(false);
      if (!canSave()) setSave(false);
    },
  };
}
