import { createEffect, createSignal, on, onCleanup, untrack, type Accessor } from 'solid-js';
import { liveActivityVersion } from '../store';
import type { Figure } from './viewFigures';

/** Reports share one read worker, so the open tab's own reads get a head start. */
export const FIGURE_DELAY_MS = 400;
/** Background figures refresh more slowly than the open tab's report. */
export const FIGURE_REFRESH_MS = 5 * 60_000;
const CHECK_MS = 60_000;

export interface FigureSource {
  /** What the figure depends on; a change reloads it. */
  key: Accessor<string>;
  load: () => Promise<Figure>;
  /** The open tab's own report, used instead of loading. Undefined while it loads; null on failure. */
  live?: Accessor<Figure | null | undefined>;
}

/** `figure` is null on failure. `stale` marks one from other filters, shown until its replacement lands. */
export interface ShownFigure { figure: Figure | null; stale: boolean }
interface Loaded { figure: Figure | null; key: string; version: number; at: number; dirty: boolean }

/** Loads the closed tabs' figures one at a time while the page is visible. Undefined until a tab's first load. */
export function createViewFigures<V extends string>(view: Accessor<V>, sources: Partial<Record<V, FigureSource>>): (v: V) => ShownFigure | undefined {
  const [loaded, setLoaded] = createSignal<Partial<Record<V, Loaded>>>({});
  const order = Object.keys(sources) as V[];
  let running = false;
  let disposed = false;

  const isDue = (v: V): boolean => {
    const source = sources[v]!, last = loaded()[v];
    if (source.live && view() === v) return false;
    if (!last || last.dirty || last.key !== source.key()) return true;
    return Date.now() - last.at >= FIGURE_REFRESH_MS && (last.figure === null || last.version !== liveActivityVersion());
  };

  async function run(): Promise<void> {
    if (running) return;
    running = true;
    try {
      while (!disposed && !document.hidden) {
        const next = untrack(() => order.find(isDue));
        if (!next) return;
        const source = sources[next]!;
        const key = untrack(source.key), version = untrack(liveActivityVersion);
        const figure = await source.load().catch((err: unknown) => {
          console.error(`[activity] ${next} figure failed:`, err);
          return null;
        });
        if (!disposed) setLoaded((all) => ({ ...all, [next]: { figure, key, version, at: Date.now(), dirty: false } }));
      }
    } finally { running = false; }
  }

  // Work done in a tab (a new eval case, a price change) shows once it closes.
  createEffect(on(view, (_next, previous) => {
    if (previous && loaded()[previous]) setLoaded((all) => ({ ...all, [previous]: { ...all[previous]!, dirty: true } }));
    return view();
  }));
  createEffect(() => {
    view();
    for (const v of order) sources[v]!.key();
    const timer = setTimeout(() => void run(), FIGURE_DELAY_MS);
    onCleanup(() => clearTimeout(timer));
  });
  const check = () => void run();
  const timer = setInterval(check, CHECK_MS);
  document.addEventListener('visibilitychange', check);
  onCleanup(() => {
    disposed = true;
    clearInterval(timer);
    document.removeEventListener('visibilitychange', check);
  });

  return (v) => {
    const source = sources[v];
    if (!source) return undefined;
    const live = view() === v ? source.live?.() : undefined;
    if (live !== undefined) return { figure: live, stale: false };
    const last = loaded()[v];
    return last && { figure: last.figure, stale: last.key !== source.key() };
  };
}
