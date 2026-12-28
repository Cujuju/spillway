import { maskEmails } from '@shared/privacy';
import { validatePreview } from '../lib/contextReview';
import { ContextReview, SavedContexts } from './ContextReview';
import { createEffect, createSignal, For, on, onCleanup, Show, untrack } from 'solid-js';
import { settingKey, type KindStat, type SettingReport, type ThinkingQuery, type ThinkingSetting } from '@shared/thinking';
import { captureAdvice, DEFAULT_TEST_TURNS, MIN_KIND_GRADED, TEST_TURN_CHOICES, type AlternativeResult, type Assessment, type ContextCaseSummary, type ContextSelection, type ContextStart, type PromptSource, type TestPlan, type ThinkingTest, type TurnGrade } from '@shared/thinkingTest';
import { dateTime, usd } from '../lib/format';
import { defaultAlternatives } from '../lib/thinkingTests';
import { KIND_TEXT, settingName, share } from '../lib/thinkingReport';
import { Dialog, Seg } from './ui';
import { appLocale } from '@shared/timeFormat';

/** "18 of 20 matched" with a bar; "too few to tell" under MIN_KIND_GRADED; "not tested" without a result. */
export function Matched(props: { result: { matched: number; graded: number } | undefined; small?: boolean; prompt?: boolean }) {
  const verb = () => props.prompt ? 'passed' : 'matched';
  return (
    <Show when={props.result && props.result.graded > 0 && props.result} fallback={<span class="muted">not tested</span>}>
      {(r) => (
        <Show when={!props.small || r().graded >= MIN_KIND_GRADED} fallback={<span class="muted" title={`${r().matched} of ${r().graded} ${verb()}`}>too few to tell</span>}>
          <span class="think-hit">{r().matched} of {r().graded} {verb()}<span class="think-hit-bar" aria-hidden="true"><i style={{ width: `${(r().matched / r().graded) * 100}%` }} /></span></span>
        </Show>
      )}
    </Show>
  );
}

/** Picks what to test, shows what the plan can replay and what it costs, then starts it. Contextual preparation requires separate consent. */
export function TestDialog(props: { s: SettingReport; query: ThinkingQuery; onStarted: (test: ThinkingTest) => void; onClose: () => void }) {
  const choices = () => props.s.alternatives.filter((a) => a.method !== 'mixed').map((a) => a.setting);
  // Starts from the verdict's two alternatives; the user's ticks own it after that.
  const [picked, setPicked] = createSignal<string[]>(untrack(() => defaultAlternatives(props.s).map(settingKey)));
  const [turns, setTurns] = createSignal<number>(DEFAULT_TEST_TURNS);
  const [assessment, setAssessment] = createSignal<Assessment>('completion');
  const [source, setSource] = createSignal<PromptSource>('captures');
  const [draw, setDraw] = createSignal(0);
  const [plan, setPlan] = createSignal<TestPlan | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const chosen = (): ThinkingSetting[] => choices().filter((c) => picked().includes(settingKey(c)));
  const toggle = (key: string) => setPicked((p) => (p.includes(key) ? p.filter((k) => k !== key) : [...p, key]));
  const contextual = () => assessment() === 'contextual';
  const [saved, setSaved] = createSignal(false);
  const [revision, setRevision] = createSignal<ContextCaseSummary>();
  const changeAssessment = (value: Assessment) => {
    if (value === assessment()) return;
    setAssessment(value);
    setSaved(false);
    setRevision(undefined);
  };
  const browsing = () => contextual() && saved();
  let request = 0;
  let preparing: string | undefined;
  onCleanup(() => {
    request++;
    if (preparing) void window.api.thinkingTestCancel(preparing).catch(() => console.error('[thinking] Could not cancel preparation.'));
  });
  onCleanup(window.api.onActivityReset(untrack(() => props.onClose)));
  const starting = () => busy() && (!contextual() || !!plan()?.checks);
  const close = () => { if (!starting()) props.onClose(); };
  // A plan is only good for the choices it was made from.
  createEffect(on([picked, turns, assessment, source, draw, saved, revision], () => {
    const id = ++request;
    setPlan(null); setError(null);
    if (browsing()) {
      const row = revision();
      if (row) void window.api.thinkingContextLoad(row.id, row.revision).then(p => {
        if (id === request) setPlan(validatePreview(p, true));
      }).catch((err: unknown) => { if (id === request) setError(err instanceof Error ? err.message : 'Could not load this version. Return to saved cases and try again.'); });
      return;
    }
    if (!chosen().length) return;
    window.api.thinkingTestPlan({ assessment: assessment(), source: source(), query: props.query, setting: props.s.setting, alternatives: chosen(), turns: turns() })
      .then((p) => {
        if (id !== request) return;
        if (!p) throw new Error('Sample canceled. Reshuffle to try again.');
        if (contextual()) {
          validatePreview(p, false);
          if ((p.source ?? 'captures') !== source()) throw new Error('The connected Spillway instance returned a different prompt source.');
        }
        if (p.mode !== 'prompt' || (source() === 'claude-code' && p.source !== source())) throw new Error('Update the connected Spillway instance to compare standalone prompts.');
        if (assessment() !== (p.assessment ?? 'reply')) throw new Error('Update the connected Spillway instance to check task completion or choose Reply quality.');
        setPlan(p);
      })
      .catch((err: unknown) => { if (id === request) setError(err instanceof Error ? err.message : 'Could not plan the test'); });
  }));
  const prepare = async (rows: ContextSelection[]) => {
    const p = plan();
    if (!p || busy() || !rows.length || p.checks) return;
    const id = ++request;
    preparing = p.id;
    setBusy(true);
    setError(null);
    try {
      const next = await window.api.thinkingContextPrepare(p.id, rows);
      if (id === request) setPlan(validatePreview(next, true));
    } catch (err) {
      if (id === request) {
        setPlan(null);
        setError(err instanceof Error ? err.message : 'Could not prepare criteria. Reshuffle to try again.');
      }
    } finally {
      preparing = undefined;
      setBusy(false);
    }
  };
  const start = async (options?: ContextStart) => {
    const p = plan();
    if (!p || busy() || (contextual() && (!p.checks || !options))) return;
    setBusy(true);
    try { props.onStarted(await (options ? window.api.thinkingTestStart(p.id, options) : window.api.thinkingTestStart(p.id))); props.onClose(); }
    catch (err) {
      if (options) setPlan(null);
      setError(err instanceof Error ? err.message : 'Could not start the test');
    }
    finally { setBusy(false); }
  };
  const sampledTotal = () => plan()?.sampled.reduce((n, k) => n + k.turns, 0) ?? 0;

  return (
    <Dialog title={browsing() ? 'Saved contextual tests' : `Test ${settingName(props.s.setting)}`} onClose={close} actions={<>
      <button class="btn" type="button" onClick={close} disabled={starting()}>{busy() && !starting() ? 'Cancel preparation' : 'Cancel'}</button>
      <Show when={!contextual()}>
        <button class="btn primary" type="button" disabled={busy() || !plan() || sampledTotal() === 0} onClick={() => void start()}>
          {plan() && sampledTotal() > 0 ? `Run test · about ${usd(plan()!.estimatedCostUsd)}` : 'Run test'}
        </button>
      </Show>
    </>}>
      <fieldset disabled={busy()} class="think-test-controls">
        <div class="think-dialog-group">
          <Seg label="What to measure" value={assessment()} options={[{ value: 'completion', label: 'Task completion' }, { value: 'reply', label: 'Reply quality' }, { value: 'contextual', label: 'Contextual' }]} onChange={changeAssessment} />
        </div>
        <Show when={contextual()} fallback={<>
            <p class="think-dialog-lede">Each setting, including {settingName(props.s.setting)}, gets only the user prompt through your accounts. The original model grades each reply.</p>
            <p class="think-dialog-lede">{assessment() === 'completion'
              ? 'One extra check per prompt sets the same requirements for every reply. Tasks needing files, tools or earlier messages are skipped. Asking for context alone fails.'
              : 'A justified request for missing context can pass. No tools run.'}</p>
            <p class="think-dialog-lede">The estimate includes all checks and assumes every prompt gets a reply. Review prompts for private information before starting. Email addresses hidden in the preview are sent as written.</p>
        </>}>
          <div class="think-dialog-group">
            <Seg label="Contextual sample" value={saved() ? 'saved' : 'new'} options={[{ value: 'new', label: 'New sample' }, { value: 'saved', label: 'Saved cases' }]} onChange={v => { setSaved(v === 'saved'); setRevision(undefined); }} />
            <Show when={revision()}>{r => <button class="btn" onClick={() => setRevision(undefined)}>Back to cases · v{r().revision}</button>}</Show>
          </div>
          <Show when={browsing() && !revision()}><SavedContexts load={setRevision} /></Show>
        </Show>
        <Show when={!browsing() && !plan()?.checks}>
          <div class="think-dialog-group">
            <div class="think-alt-l">Compare against</div>
            <For each={choices()}>
              {(c) => (
                <label class="think-check"><input type="checkbox" checked={picked().includes(settingKey(c))} onChange={() => toggle(settingKey(c))} />{settingName(c)}</label>
              )}
            </For>
          </div>
          <Show when={props.s.setting.provider === 'claude'}>
            <div class="think-dialog-group">
              <div class="think-alt-l">Random sample from</div>
              <Seg label="Prompt source" value={source()} options={[{ value: 'captures', label: 'Recorded requests' }, { value: 'claude-code', label: 'Claude Code history' }]} onChange={setSource} />
            </div>
            <p class="think-dialog-lede">{source() === 'claude-code'
              ? 'Uses matching transcripts on the selected Spillway instance, even when request recording was off.'
              : 'Uses recorded requests from the selected instance and available ClickHouse history.'}</p>
          </Show>
          <div class="think-dialog-group">
            <Seg label="Prompts to test" value={turns()} options={TEST_TURN_CHOICES.map((n) => ({ value: n, label: `${n} prompts` }))} onChange={setTurns} />
            <button class="btn" type="button" disabled={busy() || !chosen().length || (!plan() && !error())} onClick={() => setDraw(n => n + 1)}>Reshuffle</button>
          </div>
        </Show>
        <Show when={plan()?.checks && !browsing()}><button class="btn" onClick={() => setDraw(n => n + 1)}>Discard criteria and resample</button></Show>
        <Show when={error()}>{e => <p role="alert" class="think-dialog-error">{maskEmails(e())}</p>}</Show>
        <Show when={(!browsing() || revision()) && (!error() || plan())}>
          <Show when={plan()} fallback={<p class="muted think-dialog-note">{browsing() || chosen().length ? 'Checking your turns…' : 'Pick at least one setting.'}</p>}>
            {(p) => (
              <div class="think-dialog-plan">
                <Show when={!contextual()}>
                  <p>{p().replayableTurns.toLocaleString(appLocale())} of your {p().eligibleTurns.toLocaleString(appLocale())} turns on {settingName(p().setting)} {source() === 'claude-code' ? 'have distinct prompts in Claude Code history.' : 'have recorded requests. Spillway checks each sampled prompt.'}
                    <Show when={sampledTotal() > 0}> The test uses {sampledTotal()}: {p().sampled.filter((k) => k.turns > 0).map((k) => `${k.turns} ${KIND_TEXT[k.kind].name.toLowerCase()}${k.turns === 1 ? '' : 's'}`).join(', ')}.</Show>
                    <Show when={p().clickhouseTurns > 0}> ClickHouse supplied {p().clickhouseTurns} of {sampledTotal()} prompts.</Show>
                  </p>
                  <Show when={p().prompts?.length}>
                    <details class="think-preview">
                      <summary>Review {sampledTotal()} prompts before sending</summary>
                      <ol><For each={p().prompts}>{prompt => <li>{prompt}</li>}</For></ol>
                    </details>
                  </Show>
                </Show>
                <Show when={contextual() && !p().checks}><p>{sampledTotal()} sampled from {p().eligibleTurns} turns · {p().clickhouseTurns} from ClickHouse</p></Show>
                <Show when={p().skipped.length}>
                  <ul class="think-skipped"><For each={p().skipped}>{(r) => <li>{r.turns.toLocaleString(appLocale())} · {maskEmails(r.reason)}</li>}</For></ul>
                </Show>
                <Show when={sampledTotal() === 0}><p class="think-dialog-error">{contextual() ? 'No contextual samples available.' : 'No standalone prompts in this range.'} {captureAdvice(p().skipped).join(' ')}</p></Show>
              </div>
            )}
          </Show>
        </Show>
        <Show when={contextual() && !!plan()?.contexts?.length && plan()} keyed>{p =>
          <ContextReview plan={p} saved={browsing()} busy={busy()} prepare={rows => void prepare(rows)} start={options => void start(options)} />
        }</Show>
      </fieldset>
    </Dialog>
  );
}

/** The turns a cheaper setting answered differently, with the judge's reason, then any that failed to run. */
export function MismatchDialog(props: { test: ThinkingTest; onClose: () => void }) {
  const differ = () => props.test.grades.filter((g) => g.outcome === 'differ');
  const errors = () => props.test.grades.filter((g) => g.outcome === 'error');
  const row = (g: TurnGrade) => (
    <tr><td class="num">{dateTime(g.turnAt)}</td><td>{KIND_TEXT[g.kind].name}</td><td class="name">{settingName(g.alternative)}</td><td class="how">{g.reason}</td></tr>
  );
  return (
    <Dialog title={`Turns that didn't match · ${settingName(props.test.setting)}`} onClose={props.onClose} actions={<button class="btn" type="button" onClick={props.onClose}>Close</button>}>
      <div class="table-wrap think-dialog-table">
        <table class="table think-table">
          <thead><tr><th>Turn</th><th>Kind</th><th>Replayed at</th><th>Why it differs</th></tr></thead>
          <tbody><For each={differ()}>{row}</For></tbody>
        </table>
      </div>
      <Show when={errors().length}>
        <p class="think-dialog-note muted">{errors().length} replays failed and are not counted.</p>
      </Show>
    </Dialog>
  );
}

/** A verdict's last line: not tested, testing with progress, or each alternative's result. */
export function TestStatus(props: { test: ThinkingTest | undefined; kinds: KindStat[]; onTest: () => void; onCancel: (test: ThinkingTest) => void; onResults: (test: ThinkingTest) => void }) {
  const differ = () => props.test?.grades.filter((g) => g.outcome === 'differ').length ?? 0;
  /** Samples are spread evenly across kinds, so the traffic-weighted rate can differ from the raw count. */
  const weighted = (r: AlternativeResult) => (r.weightedMatchShare === null ? '' : ` (${share(r.weightedMatchShare)} weighted)`);
  /** Kinds this setting has turns of but the alternative got no graded replay for. */
  const untested = (r: AlternativeResult) => {
    const missing = props.kinds.filter((k) => k.turns > 0 && !r.byKind.some((g) => g.kind === k.kind && g.graded > 0)).map((k) => KIND_TEXT[k.kind].name.toLowerCase());
    return missing.length ? `, not tested on ${missing.join(', ')}` : '';
  };
  return (
    <div class="think-status">
      <Show when={props.test} fallback={<><span>Estimates only, not tested yet.</span><span class="spacer" /><button class="btn" type="button" onClick={props.onTest}>Test on your turns…</button></>}>
        {(t) => (
          <Show when={t().state !== 'running'} fallback={<>
            <span>{t().contextual ? 'Contextual test' : 'Testing'} · {t().done} of {t().total} {t().tasks ? 'checks' : 'replies'} · {usd(t().costUsd)} reported so far</span><span class="spacer" />
            <button class="btn" type="button" onClick={() => props.onCancel(t())}>Cancel</button>
          </>}>
            <span>
              <Show when={t().state === 'complete'} fallback={<>{t().state === 'canceled' ? 'Test canceled.' : `Test failed: ${t().error ?? 'unknown error'}`}</>}>
                <Show when={t().tasks}>{tasks => <>{t().contextual ? 'Contextual tasks' : 'Standalone tasks'} · {Object.values(tasks()).filter(c => c.status === 'ready').length} of {Object.keys(tasks()).length} eligible · </>}</Show>
                <Show when={!t().tasks || t().grades.length} fallback="No tasks graded.">
                <For each={t().results}>{(r, i) => <>{i() ? ' · ' : ''}<b>{settingName(r.setting)}</b> {t().mode === 'prompt' ? 'passed' : 'matched on'} {r.matched} of {r.graded}{weighted(r)}{!t().tasks && untested(r)}{r.errors ? ` · ${r.errors} ungraded` : ''}</>}</For>
                </Show>
              </Show>
            </span>
            <span class="spacer" />
            <Show when={t().mode === 'prompt' && t().done > 0}><button class="btn" type="button" onClick={() => props.onResults(t())}>Compare replies</button></Show>
            <Show when={differ() > 0}><button class="link" type="button" onClick={() => props.onResults(t())}>See the {differ()} that didn't match</button></Show>
            <button class="btn ghost" type="button" onClick={props.onTest}>Test again…</button>
          </Show>
        )}
      </Show>
    </div>
  );
}
