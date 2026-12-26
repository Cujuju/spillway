import '../styles/activityScope.css';
import { addCounts, bucketKey } from '@shared/activityCounts';
import { compareEfforts } from '@shared/effort';
import { ActivityImport } from '../components/ActivityImport';
import Columns3 from 'lucide-solid/icons/columns-3';
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type Accessor, type JSX } from 'solid-js';
import { isKeyScope, type AccountScope, type ActivityScope, type ClientScope } from '@shared/activityScope';
import { ActivityScopeLine, ANY_EFFORT, DEFAULT_RANGE, DEFAULT_SOURCE, rangeLabel, type TimeFrame } from '../components/ActivityScopeLine';
import { DEFAULT_TRACE_FILTERS, TraceLimitNote, type TraceFilters } from '../components/TraceScopeParts';
import { TRACE_MAX_DAYS, type TracePage } from '@shared/sessionTrace';
import type { EvalCaseSummary } from '@shared/evalCase';
import type { PendingChart } from '../components/ActivityBoard';
import { createCompareReport } from '../lib/compareReport';
import { createThinkingReport } from '../lib/thinkingReport';
import { createWasteReport } from '../lib/wasteReport';
import type { PendingThinkingTile } from '../components/ThinkingView';
import { createPlansReport } from '../lib/plansReport';
import type { TraceResult } from '../lib/traceList';
import { createDriftReport } from '../lib/driftReport';
import { createTotalsReport } from '../lib/totalsReport';
import { createHeld, createViewPanes, createViewScroll, type ShownFigure } from '../lib/viewPanes';
import { bucketFigures, driftFigure, evalsFigure, plansFigure, thinkingFigure, tracesFigure, wasteFigure, type Figure } from '../lib/viewFigures';
import { dayText, daysToFetch, isCustomRange, RANGES, rangeSpan, type CustomRange, type Range } from '../lib/activityRange';
import type { RequestFilter } from '../components/ActivityRequests';
import { lazyRetry, preloadAtIdle } from '../lib/lazyRetry';
import { Notice, Seg } from '../components/ui';
import { ViewPane } from '../components/ViewPane';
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
const modules = {
  overview: ActivityOverview, plans: PlansView, waste: WasteView, totals: ActivityTotals, requests: ActivityRequests,
  traces: SessionTraces, drift: DriftView, thinking: ThinkingView, evals: EvalCases,
};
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

/** Only a change in the available choices should rebuild a filter, even when every bucket is replaced. */
const sameChoices = (previous: unknown, next: unknown) => JSON.stringify(previous) === JSON.stringify(next);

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
    preloadAtIdle(Object.values(modules));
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
  const [traceResult, setTraceResult] = createSignal<TraceResult | null>(), [tracesPending, setTracesPending] = createSignal(true);
  const traceLimit = () => { const c = traceResult()?.page.coverage; return c?.limited ? c.limit : undefined; };
  const traceWindow = createMemo(() => ({ range: traceRange(), custom: traceCustom() }));
  /** The tab counts every session, whatever filters narrow the list; the last count stays while the next loads. */
  const everyTrace = createMemo<TracePage | null | undefined>((previous) => { const r = traceResult(); return r === undefined ? previous : r && r.every; });
  const [evalCases, setEvalCases] = createSignal<EvalCaseSummary[] | null>(), [evalsPending, setEvalsPending] = createSignal(true);
  const [requestsSettled, setRequestsSettled] = createSignal(false);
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
  // Until shared history answers we already query local data. An "off" answer leaves that source unchanged.
  const baseRangeKey = createMemo(() => JSON.stringify([range(), range() === 'custom' ? custom() : null, history()?.state ?? 'off']));
  const overviewRangeKey = createMemo(() => (range() === 'all' ? `all:${earliest() ?? ''}` : baseRangeKey()));
  const efforts = createMemo(() => [...new Set([...buckets().map((r) => r.reasoningEffort ?? ''), ...(effort() === ANY_EFFORT ? [] : [effort()])])].filter(Boolean).sort(compareEfforts), undefined, { equals: sameChoices });
  // The page's time frame covers every figure but those of views with their own.
  const overviewFigures = createMemo(() => bucketFigures(buckets(), scope(), overviewSpan()));
  // Reports load only in effects, which run once `panes` below exists.
  const live = (v: View) => () => panes.live(v);
  const compare = createCompareReport(live('overview'), scope, currentOverviewSpan, overviewRangeKey);
  // Waste uses `from: null` in All mode, so earliest-bucket arrival never changes its range selection.
  const waste = createWasteReport(live('waste'), scope, currentOverviewSpan, () => range() === 'all', baseRangeKey);
  // Plans covers every account and all retained history, so it shows no scope row.
  const plans = createPlansReport(live('plans'));
  const thinking = createThinkingReport(live('thinking'), scope, currentOverviewSpan, overviewRangeKey);
  const drift = createDriftReport(live('drift'), scope, () => ({ from: driftFrom(), to: driftTo() }));
  const totals = createTotalsReport(live('totals'));
  const days = createDaySummaries(live('requests'), () => requestScope());
  /** A tab's own report as its figure: undefined while loading, null on failure. */
  const createFigure = <R,>(report: Accessor<R | null | undefined>, figure: (r: R) => Figure) => createMemo(() => { const r = report(); return r ? figure(r) : r as null | undefined; });
  // Background order: cheap reads first. Thinking, Plans and Overview share a worker with the open tab, so the last is the one just left.
  const panes = createViewPanes<View>(view, {
    waste: { key: () => JSON.stringify([scope(), overviewRangeKey()]), pending: () => waste.pending(), figure: createFigure(() => waste.report(), wasteFigure) },
    traces: {
      key: () => JSON.stringify([source(), traceRange(), traceRange() === 'custom' ? traceCustom() : null, history()?.state]),
      pending: tracesPending, figure: createFigure(everyTrace, tracesFigure),
    },
    drift: { key: () => JSON.stringify([scope(), driftFrom(), driftTo(), history()?.state]), pending: () => drift.pending(), figure: createFigure(drift.outcome, driftFigure) },
    evals: { key: () => history()?.state ?? '', pending: evalsPending, figure: createFigure(evalCases, evalsFigure) },
    thinking: { key: () => JSON.stringify([{ ...scope(), efforts: null }, overviewRangeKey()]), pending: () => thinking.pending(), figure: createFigure(() => thinking.report(), thinkingFigure) },
    plans: {
      key: () => JSON.stringify([snapshot()?.credentials.length ?? 0, settings().activity.planPrices, settings().activity.planAccountAliases]),
      pending: plans.pending,
      figure: createFigure(() => plans.report(), plansFigure),
    },
    requests: { key: () => JSON.stringify([scope(), filter()]), pending: () => !days.loaded() || !requestsSettled() },
    totals: { key: () => JSON.stringify([scope(), period()]), pending: totals.pending },
    overview: { key: () => JSON.stringify([scope(), overviewRangeKey()]), pending: () => compare.pending() },
  });
  let status: HTMLSpanElement | undefined;
  createViewScroll(view, () => status?.closest('.page'));
  const requestScope = createHeld(live('requests'), scope);
  // The stored and failed totals ride on the filter it switches between.
  const filterOptions = createMemo(() => [
    { value: 'all' as const, label: `All ${days.stored().requests.toLocaleString(appLocale())}` },
    { value: 'failed' as const, label: `Failed ${days.stored().failed.toLocaleString(appLocale())}` },
  ]);

  const figure = (v: View): ShownFigure | undefined => {
    if (v !== 'overview' && v !== 'totals' && v !== 'requests') return panes.figure(v);
    return activityBucketStatus() === 'loading' ? undefined : { figure: overviewFigures()[v], stale: false };
  };
  const figureDates = (v: View): string | undefined => {
    if (v === 'plans' || v === 'evals') return undefined;
    return rangeLabel(v === 'traces' ? traceRange() : v === 'drift' ? driftRange() : range());
  };

  // snapshot() is already masked when "Show emails" is off.
  const accountNames = createMemo(() => new Map((snapshot()?.credentials ?? []).map((c) => [c.authIndex, c.label])));
  const accountName = (authIndex: string | null) => (authIndex ? (accountNames().get(authIndex) ?? authIndex) : 'Unknown account');
  const groups = createMemo(() => accountGroups(snapshot()?.credentials ?? [], buckets(), accounts()), undefined, { equals: sameChoices });
  const clientChoices = createMemo(() => clientOptions(buckets(), clients()), undefined, { equals: sameChoices });
  const timeFrame = (): TimeFrame | undefined => {
    if (view() === 'overview' || view() === 'waste' || view() === 'thinking') return { range: range(), custom: custom(), today: dayText(now()), onRange: setRange, onCustom: setCustom };
    if (view() === 'traces') return { range: traceRange(), custom: traceCustom(), today: dayText(now()), onRange: setTraceRange, onCustom: setTraceCustom, ranges: TRACE_RANGES, maxDays: TRACE_MAX_DAYS };
    if (view() === 'drift') return { range: driftRange(), custom: driftCustom(), today: dayText(now()), onRange: setDriftRange, onCustom: setDriftCustom, ranges: DRIFT_RANGES };
    return undefined;
  };

  const overview = {
    buckets: createHeld(live('overview'), buckets), scope: createHeld(live('overview'), scope), span: createHeld(live('overview'), overviewSpan),
  };
  const totalsScope = createHeld(live('totals'), scope), totalsPeriod = createHeld(live('totals'), period);
  const requestFilter = createHeld(live('requests'), filter);
  const traceView = {
    source: createHeld(live('traces'), source), filters: createHeld(live('traces'), traceFilters),
    window: createHeld(live('traces'), traceWindow),
  };
  const driftView = { scope: createHeld(live('drift'), scope), from: createHeld(live('drift'), driftFrom), to: createHeld(live('drift'), driftTo) };
  const thinkingQuery = createHeld(live('thinking'), () => thinking.query() || { scope: { ...scope(), efforts: null }, from: overviewSpan().from, to: overviewSpan().to });
  const content: Record<View, () => JSX.Element> = {
    overview: () => <ActivityOverview buckets={overview.buckets()} scope={overview.scope()} account={accountName} span={overview.span()} compare={compare.report()} placing={view() === 'overview' ? placing() : null} onPlacingEnd={() => setPlacing(null)} />,
    plans: () => <PlansView report={plans.report()} remotePending={plans.remotePending()} onRetry={plans.retry} />,
    waste: () => <WasteView report={waste.report()} retentionDays={settings().activity.retentionDays} />,
    totals: () => <ActivityTotals totals={totals.report() ?? []} account={accountName} scope={totalsScope()} period={totalsPeriod()} />,
    requests: () => <ActivityRequests active={panes.live('requests')} onSettled={setRequestsSettled} account={accountName} scope={requestScope()} filter={requestFilter()} days={days}
      customizing={customizing() && view() === 'requests'} onCustomized={() => setCustomizing(false)} />,
    traces: () => <SessionTraces active={panes.live('traces')} account={accountName} source={traceView.source()} filters={traceView.filters()} onFilters={filterTraces} onResult={setTraceResult} onPending={setTracesPending} onEval={startEval} window={traceView.window()} />,
    drift: () => <DriftView active={panes.live('drift')} report={drift} scope={driftView.scope()} from={driftView.from()} to={driftView.to()} account={accountName} />,
    thinking: () => <ThinkingView report={thinking.report()} query={thinkingQuery()} placing={view() === 'thinking' ? placingThinking() : null} onPlacingEnd={() => setPlacingThinking(null)} />,
    evals: () => <EvalCases active={panes.live('evals')} traceId={evalSource()} onSourceUsed={() => setEvalSource(undefined)} onList={setEvalCases} onPending={setEvalsPending} />,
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
            <Show when={view() === 'overview'}><AddComboSelect report={compare.report()} onPick={setPlacing} /><AddChartSelect onPick={setPlacing} /></Show>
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
        <ViewTabs label="Activity views" value={view()} groups={VIEW_GROUPS} onChange={setView} preload={(v) => void modules[v].preload()} figure={figure} note={figureDates} />
        <span class="header-status" ref={status}><ActivityImport /></span>
      </PageHeader>

      <Show when={history()?.state === 'unavailable' && view() !== 'plans'}>
        <Notice tone="warn">ClickHouse history is unavailable. Showing this device only.</Notice>
      </Show>
      <Show when={proxyStatus()?.state !== 'running'}>
        <Notice>Proxy activity appears while the proxy is running. Local usage syncs automatically.</Notice>
      </Show>

      <For each={VIEWS}>{(v) => <ViewPane mounted={panes.mounted(v)} state={panes.state(v)} fixed={v === 'requests'}>{content[v]()}</ViewPane>}</For>
    </>
  );
}
