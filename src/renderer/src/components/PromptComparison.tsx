import { createMemo, createResource, createSignal, For, Show } from 'solid-js';
import { settingKey } from '@shared/thinking';
import { baselineComparison, type ThinkingTest } from '@shared/thinkingTest';
import { dateTime, usd } from '../lib/format';
import { settingName } from '../lib/thinkingReport';
import { Dialog } from './ui';

// Single replies often cost a fraction of a cent.
const COST_DIGITS = 5;
const cost = (amount?: number | null) => amount == null ? 'Cost unavailable' : usd(amount, COST_DIGITS);

export function PromptComparison(props: { test: ThinkingTest; onClose: () => void }) {
  const [index, setIndex] = createSignal(0);
  const count = () => props.test.total / props.test.results.length;
  const grades = createMemo(() => props.test.grades.filter(g => g.promptIndex === index()));
  const [details] = createResource(() => ({ id: props.test.id, index: index() }), q => window.api.thinkingTestReplies(q.id, q.index));
  // Hide the previous prompt while the selected one is in flight.
  const current = () => details.state === 'ready' ? details() : null;
  return (
    <Dialog class="think-comparison" title="Compare replies" onClose={props.onClose} actions={
      <button class="btn" type="button" onClick={props.onClose}>Close</button>
    }>
      <div class="table-wrap">
        <table class="table think-table">
          <thead><tr><th>Setting</th><th>Passed</th><th>When baseline passed</th><th>Ungraded</th><th class="num">Reply cost</th></tr></thead>
          <tbody>
            <For each={props.test.results}>{r => {
              const key = () => settingKey(r.setting);
              const paired = createMemo(() => baselineComparison(props.test, r.setting));
              return (
                <tr>
                  <td class="name">{settingName(r.setting)}</td>
                  <td>{r.graded ? `${r.matched} of ${r.graded}` : '—'}</td>
                  <td>
                    <Show when={key() !== settingKey(props.test.setting)} fallback="Baseline">
                      {paired().graded ? `${paired().passed} of ${paired().graded} passed` : 'No graded pairs'}
                      <For each={paired().misses}>{miss => <button type="button" class="link" onClick={() => setIndex(miss)}>Miss #{miss + 1}</button>}</For>
                    </Show>
                  </td>
                  <td>{r.errors}</td><td class="num">{cost(r.costUsd)}</td>
                </tr>
              );
            }}</For>
          </tbody>
        </table>
      </div>
      <p class="think-dialog-lede">Reply costs use reported tokens at list prices. Grading cost · {cost(props.test.gradingCostUsd)}. Only graded pairs count. A clarification can pass. Review replies before restarting Spillway or rerunning the test.</p>
      <div class="think-dialog-group">
        <button class="btn" type="button" disabled={!index()} onClick={() => setIndex(i => i - 1)}>Previous</button>
        <b aria-live="polite">Prompt {index() + 1} of {count()}</b>
        <button class="btn" type="button" disabled={index() + 1 >= count()} onClick={() => setIndex(i => i + 1)}>Next</button>
        <Show when={grades()[0]}>{g => <span class="muted">{dateTime(g().turnAt)}</span>}</Show>
      </div>
      <Show when={current()} fallback={<p class="muted">{details.loading ? 'Loading replies…' : details.error ? 'Could not load replies.' : 'Only scores and costs were saved. Reply text is available on the device that ran the test until restart or the next test for this setting.'}</p>}>
        {d => <p class="think-prompt">{d().prompt}</p>}
      </Show>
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
    </Dialog>
  );
}
