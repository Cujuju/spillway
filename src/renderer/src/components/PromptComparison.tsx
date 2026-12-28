import { ContextInput } from './ContextReview';
import { createMemo, createResource, createSignal, For, Show } from 'solid-js';
import { settingKey } from '@shared/thinking';
import { baselineComparison, costPerPass, MIN_KIND_GRADED, savingPerPass, TASK_CATEGORIES, type TaskCheck, type ThinkingTest } from '@shared/thinkingTest';
import { dateTime, usd } from '../lib/format';
import { settingName, share } from '../lib/thinkingReport';
import { Dialog } from './ui';

// Single replies often cost a fraction of a cent.
const COST_DIGITS = 5;
const cost = (amount?: number | null) => amount == null ? 'Cost unavailable' : usd(amount, COST_DIGITS);

const taskLabel: Record<TaskCheck['status'], string> = {
  ready: 'Eligible', tools: 'Needs tools or files', context: 'Missing context', error: 'Screening failed',
};
function retained(pair: ReturnType<typeof baselineComparison>) {
  if (!pair.graded) return '—';
  const rate = pair.graded >= MIN_KIND_GRADED ? ` (${share(pair.passed / pair.graded)})` : '';
  return `${pair.passed} of ${pair.graded}${rate}`;
}

function TaskSummary(props: { test: ThinkingTest }) {
  const checks = createMemo(() => Object.values(props.test.tasks ?? {}));
  const categories = () => TASK_CATEGORIES.filter(c => checks().some(t => t.category === c && t.status === 'ready'));
  const alternatives = () => props.test.results.filter(r => settingKey(r.setting) !== settingKey(props.test.setting));
  return <>
    <p class="think-dialog-lede">
      <For each={(['ready', 'context', 'tools', 'error'] as const)}>{(status, i) => <>
        {i() ? ' · ' : ''}{taskLabel[status]} <b>{checks().filter(t => t.status === status).length}</b>
      </>}</For>
    </p>
    <Show when={categories().length} fallback={<p class="think-dialog-lede">No eligible tasks to compare. Excluded prompts count as neither passes nor failures.</p>}>
      <p class="think-dialog-lede">Of the tasks {settingName(props.test.setting)} passed, how many did each alternative also pass? Truncated replies and refusals count as failures. Only pairs with two grades count. Results apply to this sample of {props.test.contextual ? 'reviewed conversations' : 'standalone prompts'}.</p>
      <div class="table-wrap">
        <table class="table think-table">
          <thead><tr><th>Task</th><For each={alternatives()}>{r => <th>{settingName(r.setting)}</th>}</For></tr></thead>
          <tbody><For each={categories()}>{category => <tr>
            <td class="name">{category}</td>
            <For each={alternatives()}>{r => {
              const pair = createMemo(() => baselineComparison(props.test, r.setting, category));
              return <td>{retained(pair())}{pair().ungraded ? ` · ${pair().ungraded} ungraded` : ''}</td>;
            }}</For>
          </tr>}</For></tbody>
        </table>
      </div>
    </Show>
  </>;
}

export function PromptComparison(props: { test: ThinkingTest; onClose: () => void }) {
  const [index, setIndex] = createSignal(0);
  const count = () => props.test.total / props.test.results.length;
  const task = () => props.test.tasks?.[index()];
  const grades = createMemo(() => props.test.grades.filter(g => g.promptIndex === index()));
  const [details] = createResource(() => ({ id: props.test.id, index: index() }), q => window.api.thinkingTestReplies(q.id, q.index));
  // Hide the previous prompt while the selected one is in flight.
  const current = () => details.state === 'ready' ? details() : null;
  return (
    <Dialog class="think-comparison" title={props.test.contextual ? 'Contextual test · Compare replies' : 'Compare replies'} onClose={props.onClose} actions={
      <button class="btn" type="button" onClick={props.onClose}>Close</button>
    }>
      <Show when={props.test.tasks}><TaskSummary test={props.test} /></Show>
      <div class="table-wrap">
        <table class="table think-table">
          <thead><tr><th>Setting</th><th>Passed</th><th>When baseline passed</th><th>Ungraded</th><th class="num">Reply cost</th><Show when={props.test.tasks}><th class="num">Cost / pass</th></Show></tr></thead>
          <tbody>
            <For each={props.test.results}>{r => {
              const key = () => settingKey(r.setting);
              const perPass = () => costPerPass(props.test, r);
              const saving = () => savingPerPass(props.test, r);
              const paired = createMemo(() => baselineComparison(props.test, r.setting));
              return (
                <tr>
                  <td class="name">{settingName(r.setting)}</td>
                  <td>{r.graded ? `${r.matched} of ${r.graded}` : '—'}</td>
                  <td>
                    <Show when={key() !== settingKey(props.test.setting)} fallback="Baseline">
                      {paired().graded ? retained(paired()) : 'No graded pairs'}
                      <For each={paired().misses}>{miss => <button type="button" class="link" onClick={() => setIndex(miss)}>Miss #{miss + 1}</button>}</For>
                    </Show>
                  </td>
                  <td>{r.errors}</td><td class="num">{cost(r.costUsd)}</td>
                  <Show when={props.test.tasks}>
                    <td class="num">
                      {perPass() == null ? '—' : cost(perPass())}
                      <Show when={saving()}><span class="sub">{share(Math.abs(saving()!))} {saving()! < 0 ? 'more' : 'less'}</span></Show>
                    </td>
                  </Show>
                </tr>
              );
            }}</For>
          </tbody>
        </table>
      </div>
      <p class="think-dialog-lede">Reply costs use reported tokens at list prices. Checks · {cost(props.test.gradingCostUsd)}. {props.test.tasks ? 'Cost per pass includes failed replies and excludes checks. No files or tools were used.' : 'Only graded pairs count. A clarification can pass.'} Review replies before restarting Spillway or rerunning the test.</p>
      <div class="think-dialog-group">
        <button class="btn" type="button" disabled={!index()} onClick={() => setIndex(i => i - 1)}>Previous</button>
        <b aria-live="polite">Prompt {index() + 1} of {count()}</b>
        <button class="btn" type="button" disabled={index() + 1 >= count()} onClick={() => setIndex(i => i + 1)}>Next</button>
        <Show when={task()}>{t => <span>{[t().category, taskLabel[t().status]].filter(Boolean).join(' · ')}</span>}</Show>
        <Show when={grades()[0]}>{g => <span class="muted">{dateTime(g().turnAt)}</span>}</Show>
      </div>
      <Show when={current()} fallback={<p class="muted">{details.loading ? 'Loading replies…' : details.error ? 'Could not load replies.' : 'Only scores and costs were saved. Reply text is available on the device that ran the test until restart or the next test for this setting.'}</p>}>
        {d => <>
          <Show when={d().messages} fallback={<p class="think-prompt">{d().prompt}</p>}>
            {messages => <ContextInput messages={messages()} prompt={d().prompt} />}
          </Show>
          <Show when={d().criteria}>{criteria => <p class="think-dialog-lede"><b>{task()?.status === 'ready' ? 'Requirements' : 'Excluded'}</b> · {criteria()}</p>}</Show>
        </>}
      </Show>
      <Show when={!props.test.tasks || task()?.status === 'ready'}>
        <div class="think-replies">
          <For each={props.test.results}>{r => {
            const key = () => settingKey(r.setting);
            const grade = () => grades().find(g => settingKey(g.alternative) === key());
            const reply = () => current()?.replies[key()];
            return (
              <section>
                <b>{settingName(r.setting)}</b>
                <Show when={grade()} fallback={<p class="muted">No reply recorded</p>}>
                  {g => <>
                    <p><strong class={g().outcome}>{g().outcome === 'pass' ? 'Acceptable' : g().outcome === 'fail' ? 'Unacceptable' : 'Ungraded'}</strong> · {cost(g().costUsd)}</p>
                    <p class="muted">{reply()?.reason || g().reason}</p>
                    <Show when={reply()?.text}>{text => <div class="think-reply">{text()}</div>}</Show>
                  </>}
                </Show>
              </section>
            );
          }}</For>
        </div>
      </Show>
    </Dialog>
  );
}
