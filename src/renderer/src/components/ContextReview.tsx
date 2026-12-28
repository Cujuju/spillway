import { createResource, createSignal, For, Show, untrack } from 'solid-js';
import { maskEmails } from '@shared/privacy';
import { MAX_CRITERIA_CHARS, type ContextCaseSummary, type ContextMessage, type ContextSelection, type ContextStart, type TestPlan } from '@shared/thinkingTest';
import { createContextReview, validOmitStarts } from '../lib/contextReview';
import { dateTime, usd } from '../lib/format';
import { Dialog } from './ui';

export function ContextInput(props: { messages: ContextMessage[]; prompt: string }) {
  return <div class="think-prompt think-context">
    <For each={props.messages}>{m => <section><b>{m.role === 'user' ? 'User' : 'Assistant'}</b>{maskEmails(m.text)}</section>}</For>
    <section><b>Prompt</b>{maskEmails(props.prompt)}</section>
  </div>;
}

export function SavedContexts(props: { load: (row: ContextCaseSummary) => void }) {
  const [cases, { mutate }] = createResource(() => window.api.thinkingContextList());
  const [deleting, setDeleting] = createSignal<ContextCaseSummary>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal(false);
  const remove = async (id: string) => {
    if (busy()) return;
    setBusy(true);
    try {
      await window.api.thinkingContextDelete(id);
      mutate(rows => rows?.filter(c => c.id !== id));
      setDeleting(undefined);
    } catch { setError(true); }
    finally { setBusy(false); }
  };
  const close = () => { if (!busy()) setDeleting(undefined); };
  return <>
    <Show when={!cases.error} fallback={<p class="think-dialog-error">Could not list saved cases. Check the connected instance supports contextual tests.</p>}>
      <Show when={!cases.loading} fallback={<p class="muted">Loading cases…</p>}>
        <For each={cases()} fallback={<p class="muted">No saved contextual cases on this instance.</p>}>{c =>
          <div class="think-dialog-group">
            <span>{maskEmails(c.setting.model)} · {c.setting.effort} · {dateTime(c.createdAt)} · v{c.revision} · {c.count} prompts</span>
            <button type="button" class="btn" onClick={() => props.load(c)}>Preview</button>
            <button type="button" class="btn danger" onClick={() => { setError(false); setDeleting(c); }}>Delete…</button>
          </div>
        }</For>
      </Show>
    </Show>
    <Show when={deleting()}>{c =>
      <Dialog title="Delete all revisions?" onClose={close} actions={<>
        <button class="btn" disabled={busy()} onClick={close}>Cancel</button>
        <button class="btn danger" disabled={busy()} onClick={() => void remove(c().id)}>Delete all revisions</button>
      </>}>
        <p>This permanently deletes every version of the contextual case containing {maskEmails(c().setting.model)} v{c().revision} from {dateTime(c().createdAt)}.</p>
        <Show when={error()}><p class="think-dialog-error">Could not delete this case.</p></Show>
      </Dialog>
    }</Show>
  </>;
}

const statuses = { tools: 'Needs tools or files', context: 'Missing context', error: 'Screening failed', ready: 'Ready' };

/** Mounted with a keyed plan so approvals never carry across previews. */
export function ContextReview(props: {
  plan: TestPlan; saved: boolean; busy: boolean;
  prepare: (rows: ContextSelection[]) => void; start: (options: ContextStart) => void;
}) {
  const review = untrack(() => createContextReview(props.plan, props.saved));
  const [index, setIndex] = createSignal(0);
  const row = () => review.windows()[index()]!;
  const sample = () => props.plan.contexts![index()]!;
  const check = () => props.plan.checks?.[index()];
  const count = () => review.windows().length;
  const estimate = () => usd(props.plan.estimatedCostUsd);
  return <>
    <p class="think-dialog-lede">Baseline · {maskEmails(props.plan.setting.model)} · {props.plan.setting.effort} ({props.plan.setting.provider})<br />
      Judge · original model at disabled or minimum effort<br />
      Alternatives · {props.plan.alternatives.map(s => maskEmails(`${s.model} · ${s.effort} (${s.provider})`)).join(', ')}</p>
    <Show when={props.plan.checks} fallback={
      <p class="think-dialog-lede">Review private text and verify each historical answer. Prepare uses quota for one check per selection. Only the original judge receives the selected messages, prompt and accepted answer to decide eligibility and draft criteria. No replies yet.</p>
    }>
      <p class="think-dialog-lede">{review.ready()} of {count()} ready. {props.saved ? 'Saved inputs and settings are fixed. Keep the criteria unchanged for an identical rerun, or edit them below.' : 'Review the criteria for each ready prompt. Excluded prompts get no replies.'}</p>
    </Show>
    <Show when={props.plan.preparationCostUsd !== undefined}>
      <p class="think-dialog-note">Preparation cost · {props.plan.preparationCostUsd == null ? 'usage unavailable' : usd(props.plan.preparationCostUsd)}</p>
    </Show>
    <p class="think-dialog-lede">Start sends the displayed messages and prompt for each ready task to every setting through your accounts. Only the judge sees the criteria and grades the replies. Emails stay masked. No tools run.</p>
    <div class="think-dialog-group">
      <button class="btn" disabled={!index()} onClick={() => setIndex(i => i - 1)}>Previous</button>
      <select class="input" aria-label="Review prompt" value={index()} onChange={e => setIndex(Number(e.currentTarget.value))}>
        <For each={props.plan.prompts}>{(_, i) =>
          <option value={i()} selected={i() === index()}>Prompt {i() + 1} of {count()}{props.plan.checks ? ` · ${statuses[props.plan.checks[i()]!.status]}` : review.windows()[i()]?.accepted ? ' · Verified' : ''}</option>
        }</For>
      </select>
      <button class="btn" disabled={index() + 1 >= count()} onClick={() => setIndex(i => i + 1)}>Next</button>
      <Show when={!check()}>
        <label class="think-check">Earlier messages to omit
          <select class="input" value={row().start} onChange={e => review.omit(index(), Number(e.currentTarget.value))}>
            <For each={validOmitStarts(sample().messages)}>{i => <option value={i} selected={i === row().start}>{i}</option>}</For>
          </select>
        </label>
      </Show>
    </div>
    <Show when={sample()} keyed>{s => <ContextInput messages={s.messages.slice(row().start)} prompt={props.plan.prompts![index()]!} />}</Show>
    <Show when={check()} keyed fallback={<>
      <b>Historical answer · judge only</b>
      <Show when={sample()} keyed>{s => <div class="think-prompt">{maskEmails(s.outcome)}</div>}</Show>
      <label class="think-check"><input type="checkbox" checked={row().accepted} onChange={e => review.accept(index(), e.currentTarget.checked)} />I verified this answer is acceptable. Use it as a reference.</label>
      <p class="think-dialog-note">Preparing the full sample costs about {estimate()} at list prices. Only selected prompts are sent. Replies and grading cost extra at Start.</p>
      <div class="dialog-actions"><button class="btn primary" disabled={props.busy || !review.selections().length} onClick={() => props.prepare(review.selections())}>
        {props.busy ? 'Preparing…' : `Prepare criteria · ${review.selections().length} selected`}
      </button></div>
    </>}>{c => <>
      <p>{statuses[c.status]}{c.category && ` · ${c.category}`}</p>
      <Show when={c.status === 'ready'} fallback={<div class="think-prompt">{maskEmails(c.criteria)}</div>}>
        <label class="form-field">Acceptance criteria
          <textarea class="input" maxlength={MAX_CRITERIA_CHARS} rows="5" spellcheck={false} value={review.criteria()[index()]} onInput={e => review.edit(index(), e.currentTarget.value)} />
        </label>
      </Show>
      <Show when={review.ready()}>
        <div class="think-dialog-group">
          <Show when={!review.valid()}><p class="think-dialog-error">Every ready prompt needs criteria.</p></Show>
          <label class="think-check"><input type="checkbox" checked={review.confirmed()} disabled={!review.valid()} onChange={e => review.setConfirmed(e.currentTarget.checked)} />I reviewed all ready prompts and criteria.</label>
          <Show when={review.canSave()}>
            <label class="think-check"><input type="checkbox" checked={review.save()} onChange={e => review.setSave(e.currentTarget.checked)} />{props.saved ? 'Save as new revision' : 'Save messages, prompts, criteria and settings on this instance for reruns.'}</label>
          </Show>
        </div>
        <p class="think-dialog-note">Start estimates replies and grading at list prices. Preparation is separate.</p>
        <div class="dialog-actions"><button class="btn primary" disabled={props.busy || !review.options()} onClick={() => {
          const options = review.options();
          if (options) props.start(options);
        }}>{props.busy ? 'Starting…' : `Start · about ${estimate()}`}</button></div>
      </Show>
    </>}</Show>
  </>;
}
