import { batch, createComputed, createEffect, createMemo, createRoot, createSelector, createSignal, on, onCleanup, untrack, type Accessor } from 'solid-js';
import { liveActivityVersion } from '../store';
import type { Figure } from './viewFigures';

/** Reports share one read worker, so the open tab's own reads get a head start. */
export const PANE_DELAY_MS = 400;
/** Closed tabs refresh more slowly than the open tab's report. */
export const PANE_REFRESH_MS = 5 * 60_000;
const CHECK_MS = 60_000;
/** A report that never answers gives up its turn; the other tabs still load. */
export const TURN_LIMIT_MS = 30_000;

export interface PaneSource {
  /** What the view's content depends on; a change refreshes it. */
  key: Accessor<string>;
  /** Its content is still loading. */
  pending: Accessor<boolean>;
  /** The headline read from its report: undefined until loaded, null on failure. */
  figure?: Accessor<Figure | null | undefined>;
}

/** `figure` is null on failure. `stale` marks one from other filters, shown until its replacement lands. */
export interface ShownFigure { figure: Figure | null; stale: boolean }
/** `warming` is laid out but not visible, so opening it needs no layout. */
export type PaneState = 'shown' | 'warming' | 'parked';

export interface ViewPanes<V extends string> {
  mounted: (v: V) => boolean;
  state: (v: V) => PaneState;
  /** The view may load and follow its inputs: it is open and painted, or has its background turn. */
  live: (v: V) => boolean;
  figure: (v: V) => ShownFigure | undefined;
}

const task = () => new Promise<void>((resolve) => { setTimeout(resolve); });
const frame = () => new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); });
/** The current frame has reached the screen. */
const painted = async () => { await frame(); await task(); };

const settles = (pending: Accessor<boolean>) => new Promise<void>((resolve) => {
  createRoot((dispose) => {
    const finish = () => { clearTimeout(limit); dispose(); resolve(); };
    const limit = setTimeout(finish, TURN_LIMIT_MS);
    createEffect(() => { if (!pending()) queueMicrotask(finish); });
  });
});

/** Each view keeps its own scroll position in the page they share. */
export function createViewScroll<V extends string>(view: Accessor<V>, scroller: () => Element | null | undefined): void {
  const tops = new Map<V, number>();
  let outgoing: number | undefined;
  // Runs before the views swap, while the page still has the closing view's height.
  createComputed(on(view, (_next, previous) => {
    outgoing = scroller()?.scrollTop;
    if (previous !== undefined && outgoing !== undefined) tops.set(previous, outgoing);
    return view();
  }));
  createEffect(on(view, (next) => {
    const target = tops.get(next) ?? 0;
    // Writing scrollTop forces layout of the newly revealed pane. At the top there is nothing to restore.
    if (outgoing === 0 && target === 0) return;
    const el = scroller();
    if (el) el.scrollTop = target;
  }, { defer: true }));
}

/** Follow inputs while live, then hold the last value. A cached module can mount before the live selector propagates. */
export function createHeld<T>(live: Accessor<boolean>, read: Accessor<T>): Accessor<T> {
  const initial = Symbol();
  const held = createMemo<T | typeof initial>((previous) => live() ? read() : previous, initial);
  return () => {
    const value = held();
    return value === initial ? read() : value;
  };
}

/** Keeps views mounted, so opening one only reveals it. Closed ones are built and refreshed one at a time while the page is visible. */
export function createViewPanes<V extends string>(view: Accessor<V>, sources: Record<V, PaneSource>): ViewPanes<V> {
  const order = Object.keys(sources) as V[];
  const [built, setBuilt] = createSignal<ReadonlySet<V>>(new Set([untrack(view)]));
  const [open, setOpen] = createSignal<V>(untrack(view));
  const [turn, setTurn] = createSignal<V | null>(null);
  const [settled, setSettled] = createSignal<Partial<Record<V, { key: string; version: number; at: number }>>>({});
  let running = false;
  let disposed = false;

  const mounted = (v: V) => built().has(v);
  const build = (v: V) => setBuilt((all) => (all.has(v) ? all : new Set([...all, v])));
  // A warming view stays live across the handoff, so its in-flight read and subscriptions survive.
  const live = createSelector(
    () => ({ warming: turn(), shown: view() === open() ? view() : null }),
    (v: V, panes) => panes.warming === v || panes.shown === v,
  );
  const state = (v: V): PaneState => (view() === v ? 'shown' : turn() === v ? 'warming' : 'parked');

  // Kept content paints first; only then does the view catch up with what changed while it was closed.
  createEffect(on(view, (next) => {
    if (turn() === next) {
      batch(() => { setOpen(() => next); setTurn(null); });
      return;
    }
    setTurn(null);
    if (untrack(() => mounted(next))) void painted().then(() => { if (!disposed && view() === next) setOpen(() => next); });
    else batch(() => { build(next); setOpen(() => next); });
  }, { defer: true }));

  for (const v of order) createEffect(() => {
    if (!live(v) || sources[v].pending() || document.hidden) return;
    const key = sources[v].key();
    // A new key's report starts loading in this same update, which reruns this effect first.
    let current = true;
    onCleanup(() => { current = false; });
    queueMicrotask(() => { if (current) setSettled((all) => ({ ...all, [v]: { key, version: untrack(liveActivityVersion), at: Date.now() } })); });
  });

  const isDue = (v: V): boolean => {
    if (view() === v) return false;
    const last = settled()[v];
    if (!last || last.key !== sources[v].key()) return true;
    return Date.now() - last.at >= PANE_REFRESH_MS && (sources[v].figure?.() === null || last.version !== liveActivityVersion());
  };

  async function run(): Promise<void> {
    if (running) return;
    running = true;
    const skipped = new Set<V>();
    const opened = untrack(view);
    // Opening a view ends the current turn and schedules the next run.
    const interrupted = () => disposed || document.hidden || untrack(view) !== opened;
    try {
      await settles(() => view() === opened && sources[opened].pending());
      while (!interrupted()) {
        const next = untrack(() => order.find((v) => !skipped.has(v) && isDue(v)));
        if (!next) return;
        // A view that didn't settle waits for the next check instead of taking every turn.
        skipped.add(next);
        batch(() => { build(next); setTurn(() => next); });
        await task();
        await settles(() => view() === opened && sources[next].pending());
        if (interrupted()) return;
        await painted();
        setTurn(null);
        await painted();
      }
    } finally {
      running = false;
      setTurn(null);
    }
  }

  // Keep the first deadline across quick switches. run waits for whichever view is open at that point.
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => {
    view();
    for (const v of order) sources[v].key();
    scheduled ??= setTimeout(() => {
      scheduled = undefined;
      void run();
    }, PANE_DELAY_MS);
  });
  const check = () => void run();
  const timer = setInterval(check, CHECK_MS);
  document.addEventListener('visibilitychange', check);
  onCleanup(() => {
    disposed = true;
    clearTimeout(scheduled);
    clearInterval(timer);
    document.removeEventListener('visibilitychange', check);
  });

  return {
    mounted, state, live,
    figure: (v) => {
      const figure = sources[v].figure?.();
      return figure === undefined ? undefined : { figure, stale: settled()[v]?.key !== sources[v].key() };
    },
  };
}
