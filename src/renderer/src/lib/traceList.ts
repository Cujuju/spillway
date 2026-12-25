import { createEffect, createMemo, createSignal, on, onCleanup, untrack, type Accessor } from 'solid-js';
import type { TraceAttempt, TraceCoverage, TraceNode, TracePage, TraceQuery } from '@shared/sessionTrace';
import { liveActivityVersion } from '../store';
import { traceViewQuery, type TraceWindow } from './traceViewQuery';

/** Typing settles before a query runs. */
export const QUERY_DEBOUNCE_MS = 200;

/** `every` counts all sessions in the page's time frame: the page itself unless filters narrow it, null when that count failed. */
export interface TraceResult { page: TracePage; every: TracePage | null }

export interface TraceListInputs {
  active: Accessor<boolean>;
  query: Accessor<TraceQuery>;
  window: Accessor<TraceWindow>;
  /** The first page with its count, kept while it reloads: undefined until a new query's lands, null on failure. */
  onResult: (result: TraceResult | null | undefined) => void;
  /** Whether a first page or its count is loading, reloads included. */
  onPending: (pending: boolean) => void;
}

const narrowed = (q: TraceQuery) => !!(q.text || q.nodeId || q.parentSessionId);
const typedIn = (q: TraceQuery) => JSON.stringify([q.text, q.nodeId]);

/** The Traces list, its open branch and that branch's attempts. */
export function createTraceList(inputs: TraceListInputs) {
  const { active, query } = inputs;
  const [nodes, setNodes] = createSignal<TraceNode[]>([]), [coverage, setCoverage] = createSignal<TraceCoverage>();
  const [next, setNext] = createSignal<string | null>(null), [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null), [selected, setSelected] = createSignal<TraceNode>();
  const [attempts, setAttempts] = createSignal<TraceAttempt[]>([]), [attemptNext, setAttemptNext] = createSignal<string | null>(null);
  const [attemptBusy, setAttemptBusy] = createSignal(false), [attemptError, setAttemptError] = createSignal<string | null>(null);
  const [inspected, setInspected] = createSignal<string>();
  let listGeneration = 0, resultGeneration = 0, attemptGeneration = 0, reloadGeneration = 0;
  /** The activity version the first page was last read at; undefined after a failure, so reopening tries again. */
  let loadedVersion: number | undefined;

  const begin = () => { resultGeneration++; loadedVersion = untrack(liveActivityVersion); inputs.onPending(true); };
  const finish = (result: TraceResult | null) => { if (!result?.every) loadedVersion = undefined; inputs.onResult(result); inputs.onPending(false); };
  /** The count uses the page's own bounds, so both describe one time frame. */
  const report = async (q: TraceQuery, page: TracePage) => {
    const gen = resultGeneration;
    const { source, from, to } = page.coverage;
    const every = narrowed(q)
      ? await window.api.traceQuery({ source, from, to }).catch((err: unknown) => { console.error('[activity] trace count failed:', err); return null; })
      : page;
    if (gen === resultGeneration) finish({ page, every });
  };
  const load = async (q: TraceQuery, frame: TraceWindow, before?: string): Promise<TracePage | undefined> => {
    const gen = ++listGeneration; setBusy(true); setError(null);
    if (!before) begin();
    try {
      const page = await window.api.traceQuery({ ...traceViewQuery(q, frame, before ? coverage() : undefined), before });
      if (gen !== listGeneration) return undefined;
      setNodes((old) => before ? [...old, ...page.nodes] : page.nodes); setNext(page.next); setCoverage(page.coverage);
      if (!before) void report(q, page);
      return page;
    } catch (e) {
      if (gen === listGeneration) { setError(String(e)); if (!before) finish(null); }
      return undefined;
    } finally { if (gen === listGeneration) setBusy(false); }
  };
  const loadAttempts = async (node: TraceNode, q: TraceQuery, before?: string) => {
    const gen = ++attemptGeneration; setAttemptBusy(true); setAttemptError(null);
    try {
      const bounds = traceViewQuery(q, inputs.window(), coverage());
      const page = await window.api.traceAttempts({ nodeId: node.id, from: bounds.from, to: bounds.to, source: q.source, before });
      if (gen !== attemptGeneration) return;
      setAttempts((old) => before ? [...old, ...page.attempts] : page.attempts); setAttemptNext(page.next);
    } catch (e) { if (gen === attemptGeneration) setAttemptError(String(e)); }
    finally { if (gen === attemptGeneration) setAttemptBusy(false); }
  };
  const open = (node: TraceNode | undefined) => {
    attemptGeneration++; setSelected(node); setAttempts([]); setAttemptNext(null); setInspected(undefined);
  };

  let typed = untrack(() => typedIn(query()));
  /** A typed search is about to read the list. */
  let settling = false;
  createEffect(() => {
    const q = query(), frame = inputs.window();
    // Invalidate pending replies immediately, including during the search debounce.
    listGeneration++; begin(); open(undefined);
    setNodes([]); setNext(null); setCoverage(undefined); setBusy(true); inputs.onResult(undefined);
    const typing = typedIn(q) !== typed;
    typed = typedIn(q);
    settling = typing;
    if (!typing) { void load(q, frame); return; }
    const timer = setTimeout(() => { settling = false; void load(q, frame); }, QUERY_DEBOUNCE_MS);
    onCleanup(() => clearTimeout(timer));
  });

  /** The branch as the reloaded list counts it. One outside the first page is read by ID; undefined when the time frame no longer has it. */
  const current = async (id: string, q: TraceQuery, page: TracePage): Promise<TraceNode | undefined> => {
    const { source, from, to } = page.coverage;
    return page.nodes.find((n) => n.id === id) ?? (await window.api.traceQuery({ ...q, source, from, to, nodeId: id })).nodes[0];
  };
  /** Loads the list again, then the open branch from the same time frame, so their counts agree. */
  const reload = async () => {
    if (settling) return;
    const gen = ++reloadGeneration, q = query();
    const page = await load(q, inputs.window());
    const id = selected()?.id;
    if (!page || !id) return;
    try {
      const node = await current(id, q, page);
      if (gen !== reloadGeneration || selected()?.id !== id) return;
      if (!node) { open(undefined); return; }
      setSelected(node); void loadAttempts(node, q);
    } catch (e) { if (gen === reloadGeneration && selected()?.id === id) setError(String(e)); }
  };
  onCleanup(window.api.onActivityReset(() => untrack(() => { if (active()) void reload(); })));
  createEffect(on(active, (now) => {
    if (now && loadedVersion !== liveActivityVersion()) void reload();
  }, { defer: true }));
  onCleanup(() => { listGeneration++; resultGeneration++; attemptGeneration++; reloadGeneration++; });

  const more = createMemo(() => !!next()), attemptMore = createMemo(() => !!attemptNext());
  return {
    nodes, coverage, busy, error, selected, attempts, attemptBusy, attemptError, inspected, setInspected,
    more, attemptMore,
    choose: (node: TraceNode) => { open(node); void loadAttempts(node, query()); },
    refresh: () => { open(undefined); void load(query(), inputs.window()); },
    loadMore: () => void load(query(), inputs.window(), next()!),
    loadMoreAttempts: () => { const node = selected(); if (node) void loadAttempts(node, query(), attemptNext()!); },
  };
}
