import '../styles/activityScope.css';
import { addCounts, bucketKey } from '@shared/activityCounts';
import { compareEfforts } from '@shared/effort';
import { ActivityImport } from '../components/ActivityImport';
import Columns3 from 'lucide-solid/icons/columns-3';
import { createEffect, createMemo, createSignal, onCleanup, onMount, Show } from 'solid-js';
import { isKeyScope, type AccountScope, type ActivityScope, type ClientScope } from '@shared/activityScope';
import { ActivityScopeLine, ANY_EFFORT, DEFAULT_RANGE, DEFAULT_SOURCE, rangeLabel, type TimeFrame } from '../components/ActivityScopeLine';
import { DEFAULT_TRACE_FILTERS, TraceLimitNote, type TraceFilters } from '../components/TraceScopeParts';
import { TRACE_MAX_DAYS } from '@shared/sessionTrace';
import type { PendingChart } from '../components/ActivityBoard';
import { createCompareReport } from '../lib/compareReport';
import { createThinkingReport } from '../lib/thinkingReport';
import { createWasteReport } from '../lib/wasteReport';
import type { PendingThinkingTile } from '../components/ThinkingView';
import { buildPlansReport, createPlansReport } from '../lib/plansReport';
import { traceViewQuery } from '../lib/traceViewQuery';
import { createViewFigures, type ShownFigure } from '../lib/viewFigureLoader';
import { bucketFigures, driftFigure, evalsFigure, plansFigure, thinkingFigure, tracesFigure, wasteFigure, type Figure } from '../lib/viewFigures';
import { dayText, daysToFetch, isCustomRange, RANGES, rangeSpan, type CustomRange, type Range } from '../lib/activityRange';
import type { RequestFilter } from '../components/ActivityRequests';
import { lazyRetry } from '../lib/lazyRetry';
import { Notice, Seg } from '../components/ui';
import { ViewTabs, type ViewTabGroup } from '../components/ViewTabs';
import { accountGroups, clientOptions } from '../lib/accountScope';
import { createDaySummaries } from '../lib/daySummaries';
import { persistedSignal } from '../lib/persisted';
import { TOTALS_PERIODS, type TotalsPeriod } from '../lib/totalsPeriod';
import { activityBuckets, activityBucketStatus, holdActivityDays, now, proxyStatus, settings, snapshot, subscribeActivityBuckets } from '../store';
import { PageHeader } from '../components/PageHeader';
import { appLocale } from '@shared/timeFormat';

const ActivityOverview = lazyRetry(() => import('../components/ActivityOverview').then((m) => ({ default: m.ActivityOverview })));
const ActivityRequests = lazyRetry(() => import('../components/ActivityRequests').then((m) => ({ default: m.ActivityRequests })));
const ActivityTotals = lazyRetry(() => import('../components/ActivityTotals').then((m) => ({ default: m.ActivityTotals })));
const DriftView = lazyRetry(() => import('../components/DriftView').then((m) => ({ default: m.DriftView })));
const EvalCases = lazyRetry(() => import('../components/EvalCases').then((m) => ({ default: m.EvalCases })));
const PlansView = lazyRetry(() => import('../components/PlansView').then((m) => ({ default: m.PlansView })));
const SessionTraces = lazyRetry(() => import('../components/SessionTraces').then((m) => ({ default: m.SessionTraces })));
const ThinkingView = lazyRetry(() => import('../components/ThinkingView').then((m) => ({ default: m.ThinkingView })));
const WasteView = lazyRetry(() => import('../components/WasteView').then((m) => ({ default: m.WasteView })));
const AddChartSelect = lazyRetry(() => import('../components/ActivityBoard').then((m) => ({ default: m.AddChartSelect })));
const AddComboSelect = lazyRetry(() => import('../components/ActivityBoard').then((m) => ({ default: m.AddComboSelect })));
const AddThinkingSelect = lazyRetry(() => import('../components/ThinkingView').then((m) => ({ default: m.AddThinkingSelect })));
const ThinkingCoverage = lazyRetry(() => import('../components/ThinkingView').then((m) => ({ default: m.ThinkingCoverage })));

const VIEW_GROUPS = [
  { label: 'All', tone: 'plain', views: [{ value: 'overview', label: 'Overview' }] },
  { label: 'Spend', tone: 'spend', views: [{ value: 'plans', label: 'Plans' }, { value: 'waste', label: 'Waste' }, { value: 'totals', label: 'Totals' }] },
  { label: 'Traffic', tone: 'traffic', views: [{ value: 'requests', label: 'Requests' }, { value: 'traces', label: 'Traces' }] },
  { label: 'Models', tone: 'models', views: [{ value: 'drift', label: 'Drift' }, { value: 'thinking', label: 'Thinking' }, { value: 'evals', label: 'Evals' }] },
] as const satisfies readonly ViewTabGroup<string>[];
type View = (typeof VIEW_GROUPS)[number]['views'][number]['value'];
const VIEWS: readonly View[] = VIEW_GROUPS.flatMap((g) => g.views.map((v) => v.value));
const FILTERS: readonly RequestFilter[] = ['all', 'failed'];
/** Default custom span: the last 30 days. */
const DEFAULT_CUSTOM_DAYS = 30;
/** Default Traces custom span: the last 7 days. */
const DEFAULT_TRACE_CUSTOM_DAYS = 7;
/** Presets within TRACE_MAX_DAYS. */
const TRACE_RANGES: readonly Range[] = ['24h', '7d', '30d', '90d', 'custom'];
/** Drift needs a 14-day baseline before a 7-day recent window, so its shortest range is 30 days. */
const DRIFT_RANGES: readonly Range[] = ['30d', '90d', 'custom'];
const DEFAULT_DRIFT_RANGE: Range = '30d';
/** Default Drift custom span: long enough for a baseline plus a few weeks to judge. */
const DEFAULT_DRIFT_CUSTOM_DAYS = 45;
const COLUMNS_ICON_PX = 13;
const DAY_MS = 24 * 60 * 60 * 1000;
const lastDays = (days: number): CustomRange => ({ from: dayText(Date.now() - (days - 1) * DAY_MS), to: dayText(Date.now()) });

// Match the live report cadence. The worker only requests new sequences after the first read.
const HISTORY_REFRESH_MS = 60_000;

export function Activity() {
  const [history, setHistory] = createSignal<Awaited<ReturnType<typeof window.api.activityHistory>>>();
  const buckets = createMemo(() => {
    const read = history();
    const local = activityBuckets();
    if (read?.state !== 'ok' || !read.buckets.length) return local;
    const combined = new Map(local.map(b => [bucketKey(b), b]));
    for (const remote of read.buckets) {
      const key = bucketKey(remote), previous = combined.get(key);
      const next = previous ? { ...previous } : remote;
      if (previous) addCounts(next, remote);
      if (next.requests > 0) combined.set(key, next);
      else combined.delete(key);
    }
    return [...combined.values()];
  });
  onMount(() => {
    let loading = false, disposed = false;
    const sync = async () => {
      if (loading || document.hidden) return;
      loading = true;
      try {
        const read = await window.api.activityHistory();
        if (!disposed) setHistory(read);
      } catch {
        if (!disposed) setHistory({ state: 'unavailable', error: 'Could not refresh activity history.' });
      } finally { loading = false; }
    };
    const refresh = () => void sync();
    refresh();
    const timer = setInterval(refresh, HISTORY_REFRESH_MS);
    document.addEventListener('visibilitychange', refresh);
    onCleanup(() => {
      disposed = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    });
  });
  const [view, setView] = persistedSignal<View>('activity.view', 'overview', VIEWS);
  /** The Requests column configurator is open. */
  const [customizing, setCustomizing] = createSignal(false);
  const [filter, setFilter] = persistedSignal<RequestFilter>('activity.filter', 'all', FILTERS);
  const [accounts, setAccounts] = persistedSignal<AccountScope>('activity.accounts', null, isKeyScope);
  const [clients, setClients] = persistedSignal<ClientScope>('activity.clients', null, isKeyScope);
  const [source, setSource] = persistedSignal<'proxy' | 'all'>('activity.source', DEFAULT_SOURCE, ['proxy', 'all']);
  const [period, setPeriod] = persistedSignal<TotalsPeriod>('activity.totalsPeriod', 'day', TOTALS_PERIODS.map((p) => p.value));
  const [effort, setEffort] = persistedSignal<string>('activity.effort', ANY_EFFORT, (v): v is string => typeof v === 'string');
  const [range, setRange] = persistedSignal<Range>('activity.range', DEFAULT_RANGE, RANGES);
  const [custom, setCustom] = persistedSignal<CustomRange>('activity.customRange', lastDays(DEFAULT_CUSTOM_DAYS), isCustomRange);
  const [traceRange, setTraceRange] = persistedSignal<Range>('activity.traceRange', DEFAULT_RANGE, TRACE_RANGES);
  const [traceCustom, setTraceCustom] = persistedSignal<CustomRange>('activity.traceCustomRange', lastDays(DEFAULT_TRACE_CUSTOM_DAYS), isCustomRange);
  const [driftRange, setDriftRange] = persistedSignal<Range>('activity.driftRange', DEFAULT_DRIFT_RANGE, DRIFT_RANGES);
  const [driftCustom, setDriftCustom] = persistedSignal<CustomRange>('activity.driftCustomRange', lastDays(DEFAULT_DRIFT_CUSTOM_DAYS), isCustomRange);
  const driftSpan = createMemo(() => rangeSpan(driftRange(), now(), driftCustom(), null));
  const driftFrom = createMemo(() => dayText(driftSpan().from));
  const driftTo = createMemo(() => dayText(driftSpan().to));
  const [traceFilters, setTraceFilters] = createSignal<TraceFilters>(DEFAULT_TRACE_FILTERS);
  const filterTraces = (patch: Partial<TraceFilters>) => setTraceFilters((f) => ({ ...f, ...patch }));
  const [traceLimit, setTraceLimit] = createSignal<number>();
  /** The exchange a new eval case starts from: New eval case in Traces sets it and opens Evals. */
  const [evalSource, setEvalSource] = createSignal<string>();
  const startEval = (traceId: string) => { setEvalSource(traceId); setView('evals'); };
  const [placing, setPlacing] = createSignal<PendingChart | null>(null);
  const [placingThinking, setPlacingThinking] = createSignal<PendingThinkingTile | null>(null);
  onCleanup(subscribeActivityBuckets());
  const scope = createMemo<ActivityScope>(() => ({ accounts: accounts(), clients: clients(), source: source(), efforts: effort() === ANY_EFFORT ? null : [effort()] }));
  const earliest = createMemo(() => buckets().reduce<number | null>((min, r) => (min === null || r.start < min ? r.start : min), null));
  const overviewSpan = createMemo(() => rangeSpan(range(), now(), custom(), earliest()));
  createEffect(() => holdActivityDays(daysToFetch(range(), overviewSpan(), now())));
  // Reports compute the span at emit time so live refreshes include requests after the last minute tick.
  const currentOverviewSpan = () => rangeSpan(range(), Date.now(), custom(), earliest());
  const baseRangeKey = createMemo(() => JSON.stringify([range(), range() === 'custom' ? custom() : null, history()?.state]));
  const overviewRangeKey = createMemo(() => (range() === 'all' ? `all:${earliest() ?? ''}` : baseRangeKey()));
  const compare = createCompareReport(() => view() === 'overview', scope, currentOverviewSpan, overviewRangeKey);
  // Waste uses `from: null` in All mode, so earliest-bucket arrival never changes its range selection.
  const waste = createWasteReport(() => view() === 'waste', scope, currentOverviewSpan, () => range() === 'all', baseRangeKey);
  // Plans covers every account and all retained history, so it shows no scope row.
  const plans = createPlansReport(() => view() === 'plans');
  const thinking = createThinkingReport(() => view() === 'thinking', scope, currentOverviewSpan, overviewRangeKey);
  const efforts = createMemo(() => [...new Set([...buckets().map((r) => r.reasoningEffort ?? ''), ...(effort() === ANY_EFFORT ? [] : [effort()])])].filter(Boolean).sort(compareEfforts));
  const days = createDaySummaries(() => view() === 'requests', scope);
  // The stored and failed totals ride on the filter it switches between.
  const filterOptions = createMemo(() => [
    { value: 'all' as const, label: `All ${days.stored().requests.toLocaleString(appLocale())}` },
    { value: 'failed' as const, label: `Failed ${days.stored().failed.toLocaleString(appLocale())}` },
  ]);

  // The page's time frame covers every figure but those of views with their own.
  const overviewFigures = createMemo(() => bucketFigures(buckets(), scope(), overviewSpan()));
  /** A tab's own report as its figure: undefined while loading, null on failure. */
  const live = <R,>(report: R | null | undefined, read: (r: R) => Figure) => (report ? read(report) : report as null | undefined);
  const loadedFigure = createViewFigures(view, {
    waste: {
      key: () => JSON.stringify([scope(), overviewRangeKey()]),
      load: async () => wasteFigure(await window.api.activityWaste({ scope: scope(), from: range() === 'all' ? null : currentOverviewSpan().from, to: currentOverviewSpan().to })),
      live: () => live(waste(), wasteFigure),
    },
    traces: {
      key: () => JSON.stringify([source(), traceRange(), traceRange() === 'custom' ? traceCustom() : null, history()?.state]),
      load: async () => tracesFigure(await window.api.traceQuery(traceViewQuery({ source: source() }, { range: traceRange(), custom: traceCustom() }))),
    },
    drift: {
      key: () => JSON.stringify([scope(), driftFrom(), driftTo(), history()?.state]),
      load: async () => driftFigure(await window.api.driftQuery({ from: driftFrom(), to: driftTo(), scope: scope() })),
    },
    evals: { key: () => history()?.state ?? '', load: async () => evalsFigure(await window.api.evalList()) },
    thinking: {
      key: () => JSON.stringify([{ ...scope(), efforts: null }, overviewRangeKey()]),
      load: async () => thinkingFigure(await window.api.activityThinking({ scope: { ...scope(), efforts: null }, ...currentOverviewSpan() })),
      live: () => live(thinking.report(), thinkingFigure),
    },
    plans: {
      key: () => JSON.stringify([snapshot()?.credentials.length ?? 0, settings().activity.planPrices, settings().activity.planAccountAliases]),
      load: async () => plansFigure(buildPlansReport(await window.api.activityPlanMeasurements('full'), await window.api.activityTotals())),
      live: () => live(plans.report(), plansFigure),
    },
  });
  const figure = (v: View): ShownFigure | undefined => {
    if (v !== 'overview' && v !== 'totals' && v !== 'requests') return loadedFigure(v);
    return activityBucketStatus() === 'loading' ? undefined : { figure: overviewFigures()[v], stale: false };
  };
  const figureDates = (v: View): string | undefined => {
    if (v === 'plans' || v === 'evals') return undefined;
    return rangeLabel(v === 'traces' ? traceRange() : v === 'drift' ? driftRange() : range());
  };

  // snapshot() is already masked when "Show emails" is off.
  const accountNames = createMemo(() => new Map((snapshot()?.credentials ?? []).map((c) => [c.authIndex, c.label])));
  const accountName = (authIndex: string | null) => (authIndex ? (accountNames().get(authIndex) ?? authIndex) : 'Unknown account');
  const groups = createMemo(() => accountGroups(snapshot()?.credentials ?? [], buckets(), accounts()));
  const clientChoices = createMemo(() => clientOptions(buckets(), clients()));
  const timeFrame = (): TimeFrame | undefined => {
    if (view() === 'overview' || view() === 'waste' || view() === 'thinking') return { range: range(), custom: custom(), today: dayText(now()), onRange: setRange, onCustom: setCustom };
    if (view() === 'traces') return { range: traceRange(), custom: traceCustom(), today: dayText(now()), onRange: setTraceRange, onCustom: setTraceCustom, ranges: TRACE_RANGES, maxDays: TRACE_MAX_DAYS };
    if (view() === 'drift') return { range: driftRange(), custom: driftCustom(), today: dayText(now()), onRange: setDriftRange, onCustom: setDriftCustom, ranges: DRIFT_RANGES };
    return undefined;
  };

  return (
    <>
      <PageHeader class="tabbed" below={
        <Show when={view() !== 'evals' && view() !== 'plans'}><div class="scope-row">
          <ActivityScopeLine full={view() !== 'traces'} source={source()} onSource={setSource}
            groups={groups()} accounts={accounts()} onAccounts={setAccounts}
            clients={clientChoices()} clientScope={clients()} onClients={setClients}
            efforts={efforts()} effort={effort()} onEffort={setEffort} noEffort={view() === 'thinking'}
            traces={view() === 'traces' ? { value: traceFilters(), onChange: filterTraces } : undefined} time={timeFrame()} />
          <div class="scope-row-end">
            <Show when={view() === 'overview'}><AddComboSelect report={compare()} onPick={setPlacing} /><AddChartSelect onPick={setPlacing} /></Show>
            <Show when={view() === 'thinking'}><ThinkingCoverage report={thinking.report()} /><AddThinkingSelect onPick={setPlacingThinking} /></Show>
            <Show when={view() === 'traces' && traceLimit()}>{(n) => <TraceLimitNote limit={n()} />}</Show>
            <Show when={view() === 'totals'}>
              <Seg label="Group by" value={period()} options={TOTALS_PERIODS} onChange={setPeriod} />
            </Show>
            <Show when={view() === 'requests'}>
              <button type="button" class="btn" aria-pressed={customizing()} onClick={() => setCustomizing((v) => !v)}><Columns3 size={COLUMNS_ICON_PX} />Columns</button>
              <Seg label="Requests shown" value={filter()} options={filterOptions()} onChange={setFilter} />
            </Show>
          </div>
        </div></Show>
      }>
        <h1 class="dash-title">Activity</h1>
        <ViewTabs label="Activity views" value={view()} groups={VIEW_GROUPS} onChange={setView} figure={figure} note={figureDates} />
        <span class="header-status"><ActivityImport /></span>
      </PageHeader>

      <Show when={history()?.state === 'unavailable' && view() !== 'plans'}>
        <Notice tone="warn">ClickHouse history is unavailable. Showing this device only.</Notice>
      </Show>
      <Show when={proxyStatus()?.state !== 'running'}>
        <Notice>Proxy activity appears while the proxy is running. Local usage syncs automatically.</Notice>
      </Show>

      <Show when={view() === 'overview'}>
        <ActivityOverview buckets={buckets()} scope={scope()} account={accountName} span={overviewSpan()} compare={compare()} placing={placing()} onPlacingEnd={() => setPlacing(null)} />
      </Show>
      <Show when={view() === 'waste'}>
        <WasteView report={waste()} retentionDays={settings().activity.retentionDays} />
      </Show>
      <Show when={view() === 'plans'}><PlansView report={plans.report()} remotePending={plans.remotePending()} onRetry={plans.retry} /></Show>
      <Show when={view() === 'traces'}><SessionTraces account={accountName} source={source()} filters={traceFilters()} onFilters={filterTraces} onLimit={setTraceLimit} onEval={startEval} window={{ range: traceRange(), custom: traceCustom() }} /></Show>
      <Show when={view() === 'drift'}><DriftView scope={scope()} from={driftFrom()} to={driftTo()} account={accountName} /></Show>
      <Show when={view() === 'totals'}>
        <ActivityTotals account={accountName} scope={scope()} period={period()} />
      </Show>
      <Show when={view() === 'requests'}>
        <ActivityRequests account={accountName} scope={scope()} filter={filter()} days={days} customizing={customizing()} onCustomized={() => setCustomizing(false)} />
      </Show>
      <Show when={view() === 'thinking'}><ThinkingView report={thinking.report()} query={thinking.query() || { scope: { ...scope(), efforts: null }, from: overviewSpan().from, to: overviewSpan().to }} placing={placingThinking()} onPlacingEnd={() => setPlacingThinking(null)} /></Show>
      <Show when={view() === 'evals'}><EvalCases traceId={evalSource()} onSourceUsed={() => setEvalSource(undefined)} /></Show>
    </>
  );
}
