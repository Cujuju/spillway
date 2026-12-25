import { createMemo, createSignal, Show } from 'solid-js';
import type { TraceNode, TraceQuery, TraceSource } from '@shared/sessionTrace';
import { shownText } from '../store';
import { persistedSignal } from '../lib/persisted';
import { createTraceList, type TraceListInputs } from '../lib/traceList';
import type { TraceWindow } from '../lib/traceViewQuery';
import { EXCHANGE_LAYOUTS, nodeLabel, type ExchangeLayout } from '../lib/traceFormat';
import { createExchangeSteps } from '../lib/exchangeNav';
import type { ArchiveExportOptions } from '@shared/archiveExport';
import { DiagnosticBundle } from './DiagnosticBundle';
import { PortableExportDialog } from './PortableExport';
import { RequestInspector } from './RequestInspector';
import { TraceBranches } from './TraceBranches';
import { TraceDetail } from './TraceDetail';
import { useViewShown } from './ViewPane';
import { sessionNode, type TraceFilters } from './TraceScopeParts';
import '../styles/archive.css';
import '../styles/sessionTraces.css';
import { appLocale } from '@shared/timeFormat';

/** Node IDs of unassigned exchanges; the same `trace:<id>` form as their archive ID. */
const TRACE_NODE = 'trace:';
const day = (iso: string) => new Date(iso).toLocaleDateString(appLocale(), { month: 'short', day: 'numeric' });

/** Filters, usage source and time frame come from the page's scope sentence. */
export function SessionTraces(props: {
  active: boolean;
  account: (id: string | null) => string; source: TraceSource; window: TraceWindow;
  filters: TraceFilters; onFilters: (patch: Partial<TraceFilters>) => void;
  /** The first page of each query with its count; the page shows its row cap and count. */
  onResult: TraceListInputs['onResult']; onPending: TraceListInputs['onPending'];
  /** Starts an eval case from an exchange. */
  onEval: (traceId: string) => void;
}) {
  const query = createMemo<TraceQuery>(() => ({ ...props.filters, source: props.source }));
  const [layout, setLayout] = persistedSignal<ExchangeLayout>('activity.exchangeLayout', 'panel', EXCHANGE_LAYOUTS);
  const list = createTraceList({ active: () => props.active, query, window: () => props.window, onResult: (r) => props.onResult(r), onPending: (p) => props.onPending(p) });
  const { selected, attempts, inspected, setInspected, coverage } = list;
  const [picked, setPicked] = createSignal<string[]>([]), [bundle, setBundle] = createSignal<string[]>();
  const [exporting, setExporting] = createSignal<{ selection: Pick<ArchiveExportOptions, 'query' | 'ids'>; subject: string }>();
  const navigate = (sessionId: string) => props.onFilters({ nodeId: sessionNode(sessionId), parentSessionId: undefined, text: undefined });

  const pick = (traceId: string, on: boolean) => setPicked((old) => on ? [...old, traceId] : old.filter((id) => id !== traceId));
  /** A session's exchanges in the shown time frame, or an unassigned exchange by its archive ID (the node ID); attempts without a trace have none. */
  const exportSession = (sessionId: string, label: string) => {
    const c = coverage(); if (!c) return;
    setExporting({ selection: { query: { sessionId, from: c.from, to: c.to } }, subject: `${label}, ${day(c.from)} – ${day(c.to)}` });
  };
  const exportFor = (n: TraceNode) => {
    if (n.sessionId && coverage()) return () => exportSession(n.sessionId!, nodeLabel(n));
    if (n.kind === 'unassigned' && n.id.startsWith(TRACE_NODE)) return () => setExporting({ selection: { ids: [n.id] }, subject: nodeLabel(n) });
    return undefined;
  };

  // The open exchange steps through the attempts that have one.
  const step = createExchangeSteps(createMemo(() => attempts().flatMap((a) => (a.traceId ? [a.traceId] : []))), inspected, setInspected, useViewShown());
  const exchange = (traceId: string) => (
    <RequestInspector traceId={traceId} onConversation={navigate} onClose={() => setInspected(undefined)} step={step()} onEval={props.onEval} />
  );

  return <div class="inspect trace-view">
    <Show when={list.error()}>{(e) => <p class="notice error">{shownText(e())}</p>}</Show>
    <div class="trace-columns">
      <TraceBranches coverage={coverage()} onRefresh={list.refresh} nodes={list.nodes()} busy={list.busy()} more={list.more()} selected={selected()?.id} onSelect={list.choose} onMore={list.loadMore} />
      <Show when={selected()} fallback={<section class="card"><p class="empty-note">Select a branch to see its requests and parent links.</p></section>}>{(n) => (
        <TraceDetail n={n()} attempts={attempts()} busy={list.attemptBusy()} more={list.attemptMore()} error={list.attemptError()} account={props.account}
          inspected={inspected()} layout={layout()} onLayout={setLayout} exchange={layout() === 'inline' ? exchange : undefined}
          onInspect={(id) => setInspected((old) => (old === id ? undefined : id))} onNavigate={navigate} onMore={list.loadMoreAttempts}
          onChildren={(id) => props.onFilters({ nodeId: undefined, text: undefined, parentSessionId: id })}
          picks={{ picked: picked(), onPick: pick }} onClearPicks={() => setPicked([])} onBundle={() => setBundle([...picked()])} onExport={exportFor(n())}
          panel={<Show when={layout() === 'panel' && inspected()}>{(trace) => <aside class="card exchange-panel" aria-label="Exchange">{exchange(trace())}</aside>}</Show>} />
      )}</Show>
    </div>
    <Show when={bundle()}>{(ids) => <DiagnosticBundle traceIds={ids()} onClose={() => setBundle(undefined)} />}</Show>
    <Show when={exporting()}>{(e) => <PortableExportDialog selection={e().selection} subject={e().subject} onClose={() => setExporting(undefined)} />}</Show>
  </div>;
}
