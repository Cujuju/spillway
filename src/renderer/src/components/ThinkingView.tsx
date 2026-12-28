import { createMemo, createSignal, For, Show, type JSX } from 'solid-js';
import { settingKey, type SettingReport, type ThinkingQuery, type ThinkingReport } from '@shared/thinking';
import type { ThinkingTest } from '@shared/thinkingTest';
import { createThinkingTests } from '../lib/thinkingTests';
import { PromptComparison } from './PromptComparison';
import { MismatchDialog, TestDialog, TestStatus } from './ThinkingTest';
import { THINKING_BOARD_VERSION, VERDICT_RANKS, type ThinkingPanelKind, type ThinkingPanelSpec } from '@shared/thinkingBoard';
import { usd } from '../lib/format';
import { spanText } from '../lib/compareFormat';
import { chosenSetting, perWeek, settingName } from '../lib/thinkingReport';
import { settings, shownText, updateSettings } from '../store';
import { Select } from './ui';
import { createTileBoard, TileBoard, type PendingTile, type TileDef } from './TileBoard';
import { AlternativesTable, KindsTable, ThinkingMethod, ThinkingMix, Verdict } from './ThinkingPanels';
import { appLocale } from '@shared/timeFormat';

/** Tile chrome (padding, border, header) is 52px; each minimum adds the body that must show without scrolling. */
/** A verdict: sentence, two savings, and a status line that wraps once tested. */
const VERDICT_MIN = { width: 320, height: 270 };
/** Two settings side by side: name, sentence, two bars and a three-row bucket table. */
const MIX_MIN = { width: 420, height: 340 };
/** Three kinds, the footer and the two-line recommendation. */
const KINDS_MIN = { width: 540, height: 380 };
/** The current setting and four alternatives; more scroll. */
const ALTS_MIN = { width: 480, height: 300 };
/** Five one- or two-line bullets. */
const METHOD_MIN = { width: 320, height: 170 };
/** "Where the thinking goes" shows the costliest settings, as many as the verdicts. */
const MIX_SETTINGS = VERDICT_RANKS.length;

export type PendingThinkingTile = PendingTile<ThinkingPanelSpec>;
const sameSpec = (a: ThinkingPanelSpec | undefined, b: ThinkingPanelSpec | undefined) => a?.kind === b?.kind && a?.rank === b?.rank && a?.setting === b?.setting;
const series = (rank: number) => `series-${rank + 1}`;

/** Panels a user can add back once removed. */
const ADD_CHOICES: { label: string; spec: ThinkingPanelSpec }[] = [
  ...VERDICT_RANKS.map((rank) => ({ label: rank === 0 ? 'Verdict · costliest setting' : `Verdict · setting ${rank + 1}`, spec: { kind: 'verdict' as const, rank } })),
  { label: 'Where the thinking goes', spec: { kind: 'buckets' } },
  { label: 'By kind of turn', spec: { kind: 'kinds' } },
  { label: 'Alternatives', spec: { kind: 'alternatives' } },
  { label: 'How this is worked out', spec: { kind: 'method' } },
];

export function AddThinkingSelect(props: { onPick: (tile: PendingThinkingTile) => void }) {
  return (
    <Select label="Add panel" placeholder="Add panel…" options={ADD_CHOICES.map((c, i) => ({ value: i, label: c.label }))}
      onChange={(i) => { const choice = ADD_CHOICES[i]; if (choice) props.onPick({ id: crypto.randomUUID(), label: choice.label, spec: choice.spec }); }} />
  );
}

/** Which days the report covers, for the scope row. */
export function ThinkingCoverage(props: { report: ThinkingReport | null | undefined }) {
  return (
    <Show when={props.report?.coveredFrom ? props.report : undefined}>
      {(r) => <span class="muted think-cover">Turns from {spanText({ from: r().coveredFrom!, to: r().coveredTo! })} · {r().coveredDays} days</span>}
    </Show>
  );
}

/** The setting picker in a By kind of turn or Alternatives title; each panel keeps its own choice. */
function SettingTitle(props: { report: ThinkingReport | null | undefined; prefix: string; chosen: string | undefined; onPick: (key: string) => void }) {
  const current = () => (props.report ? chosenSetting(props.report, props.chosen ?? null) : undefined);
  const rank = () => props.report?.settings.findIndex((s) => s === current()) ?? -1;
  return (
    <Show when={current()} fallback={<div class="section-label">{props.prefix}</div>}>
      {(s) => (
        <span class={`think-title ${rank() >= 0 && rank() < MIX_SETTINGS ? series(rank()) : ''}`}>
          <Show when={rank() >= 0 && rank() < MIX_SETTINGS}><span class="swatch" /></Show>
          <Select class="section-label title-switch" label="Setting" title="Change setting" value={settingKey(s().setting)}
            options={props.report!.settings.map((x) => ({ value: settingKey(x.setting), label: `${props.prefix} · ${settingName(x.setting)}` }))}
            onChange={props.onPick} />
        </span>
      )}
    </Show>
  );
}

/** Thinking's panels as tiles: verdicts for the costliest settings, where the thinking goes, kinds of turn, alternatives and the method. */
export function ThinkingView(props: { report: ThinkingReport | null | undefined; query: ThinkingQuery; placing: PendingThinkingTile | null; onPlacingEnd: () => void }) {
  const tests = createThinkingTests();
  const [testing, setTesting] = createSignal<{ s: SettingReport; query: ThinkingQuery } | null>(null);
  const [results, setResults] = createSignal<ThinkingTest | null>(null);
  // A saved case can use a baseline outside the current range or board.
  const [otherRun, setOtherRun] = createSignal<ThinkingTest>();
  const started = (test: ThinkingTest) => {
    tests.started(test);
    const source = testing();
    setOtherRun(source && settingKey(source.s.setting) !== settingKey(test.setting) ? test : undefined);
  };
  const otherStatus = () => {
    const run = otherRun();
    const current = run && tests.of(run.setting);
    return current?.id === run?.id ? current : undefined;
  };
  /** Tables show a test's results only once it has finished; the verdict shows progress. */
  const finished = (s: SettingReport) => { const t = tests.of(s.setting); return t?.state === 'complete' ? t : undefined; };
  const state = createTileBoard<ThinkingPanelSpec>(() => settings().activity.thinkingBoard,
    (b) => updateSettings((d) => { d.activity.thinkingBoard = { version: THINKING_BOARD_VERSION, ...b }; }));
  const chosen = (spec: () => ThinkingPanelSpec) => (props.report ? chosenSetting(props.report, spec().setting ?? null) : undefined);
  const pick = (id: string, spec: () => ThinkingPanelSpec) => (key: string) => void state.save(state.layout(), { id, spec: { ...spec(), setting: key } });
  const settingTitle = (prefix: string, spec: () => ThinkingPanelSpec, id: string) => <SettingTitle report={props.report} prefix={prefix} chosen={spec().setting} onPick={pick(id, spec)} />;
  const ready = (body: (r: ThinkingReport) => JSX.Element) => (
    // Keyed: `body` reads plain values, so a new report or setting rebuilds it.
    <Show when={props.report && props.report.settings.length > 0 ? props.report : undefined} keyed fallback={<div class="muted">{props.report === undefined ? 'Loading…' : 'No turns in this range yet.'}</div>}>
      {(r) => body(r)}
    </Show>
  );
  const withSetting = (spec: () => ThinkingPanelSpec, body: (r: ThinkingReport, s: SettingReport) => JSX.Element) => ready((r) => <Show when={chosen(spec)} keyed>{(s) => body(r, s)}</Show>);
  const peakMedian = createMemo(() => props.report?.settings.reduce((peak, s) => Math.max(peak, s.medianTurnCostUsd), 0) ?? 0);
  const rankOf = (spec: () => ThinkingPanelSpec) => spec().rank ?? 0;
  const at = (spec: () => ThinkingPanelSpec) => props.report?.settings[rankOf(spec)];

  const DEFS: Record<ThinkingPanelKind, TileDef<ThinkingPanelSpec>> = {
    verdict: {
      minSize: VERDICT_MIN, removeLabel: 'Remove verdict',
      createHead: (spec) => (
        <>
          <div class="section-label"><Show when={at(spec)} fallback={`Setting ${rankOf(spec) + 1}`}>
            {(s) => <span class={`think-title ${series(rankOf(spec))}`}><span class="swatch" />{settingName(s().setting)}</span>}
          </Show></div>
          <Show when={at(spec) && props.report}>{(r) => <span class="chart-head-note num">{usd(at(spec)!.costUsdPerWeek, 0)} a week · {Math.round(perWeek(r(), at(spec)!.turns)).toLocaleString(appLocale())} turns</span>}</Show>
        </>
      ),
      createBody: (spec) => ready(() => <Show when={at(spec)} fallback={<div class="muted">No other setting in this range.</div>}>{(s) => <Verdict s={s()} peakMedian={peakMedian()} status={<TestStatus test={tests.of(s().setting)} kinds={s().kinds} onTest={() => setTesting({ s: s(), query: props.query })} onCancel={tests.cancel} onResults={setResults} />} />}</Show>),
    },
    buckets: {
      minSize: MIX_MIN,
      createHead: () => <><div class="section-label">Where the thinking goes</div><span class="chart-head-note">Thinking per turn. Light: under 2K tokens. Typical: 2K to 20K. Heavy: over 20K.</span></>,
      createBody: () => ready((r) => (
        <div class="think-mixes">
          <For each={r.settings.slice(0, MIX_SETTINGS)}>{(s, i) => <ThinkingMix report={r} s={s} series={series(i())} />}</For>
        </div>
      )),
    },
    kinds: {
      minSize: KINDS_MIN,
      createHead: (spec, id) => <>{settingTitle('By kind of turn', spec, id)}<span class="chart-head-note">Sorted by what a turn looks like, not by what you asked.</span></>,
      createBody: (spec) => withSetting(spec, (r, s) => <KindsTable report={r} s={s} test={finished(s)} />),
    },
    alternatives: {
      minSize: ALTS_MIN, bleed: true,
      createHead: (spec, id) => <>{settingTitle('Alternatives', spec, id)}<span class="chart-head-note">Every cost and saving here is an estimate.</span></>,
      createBody: (spec) => withSetting(spec, (_r, s) => <AlternativesTable s={s} test={finished(s)} />),
    },
    method: {
      minSize: METHOD_MIN,
      createHead: () => <div class="section-label quiet">How this is worked out</div>,
      createBody: () => <ThinkingMethod />,
    },
  };

  return (
    <>
      <p class="think-est">
        Costs are estimates at API list prices. On a subscription, read them as how fast you use your limits.
        <Show when={props.report?.untracked.requests}>
          {' '}Not counted: {props.report!.untracked.requests.toLocaleString(appLocale())} requests ({usd(props.report!.untracked.costUsd)}) with no recorded effort or from before turns were recorded.
        </Show>
      </p>
      <Show when={otherStatus()}>{t =>
        <div class="think-dialog-group">
          <span>Contextual test · {settingName(t().setting)} · {t().state} · {t().done} of {t().total} checks</span>
          <Show when={t().error}>{message => <span class="think-dialog-error">{shownText(message())}</span>}</Show>
          <Show when={t().state === 'running'} fallback={<>
            <button class="btn" disabled={!t().done} onClick={() => setResults(t())}>Compare replies</button>
            <button class="btn" onClick={() => setOtherRun(undefined)}>Dismiss</button>
          </>}>
            <button class="btn" onClick={() => tests.cancel(t())}>Cancel</button>
          </Show>
        </div>
      }</Show>
      <TileBoard class="activity-board" state={state} def={(kind) => DEFS[kind]} same={sameSpec} placing={props.placing} onPlacingEnd={props.onPlacingEnd}
        empty="No panels. Use “Add panel” to place one." placeBelowLabel="Place below all panels" />
      <Show when={testing()}>{(t) => <TestDialog s={t().s} query={t().query} onStarted={started} onClose={() => setTesting(null)} />}</Show>
      <Show when={results()}>{(t) => <Show when={t().mode === 'prompt'} fallback={<MismatchDialog test={t()} onClose={() => setResults(null)} />}>
        <PromptComparison test={t()} onClose={() => setResults(null)} />
      </Show>}</Show>
    </>
  );
}
