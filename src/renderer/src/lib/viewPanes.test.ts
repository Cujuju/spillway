import { createComputed, createEffect, createRoot, createSignal, untrack } from 'solid-js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Figure } from './viewFigures';

const [version, setVersion] = createSignal(0);
vi.mock('../store', () => ({ liveActivityVersion: () => version() }));
const { createHeld, createViewPanes, createViewScroll, PANE_DELAY_MS, PANE_REFRESH_MS, TURN_LIMIT_MS } = await import('./viewPanes');

type View = 'overview' | 'waste' | 'evals';
const fig = (text: string): Figure => ({ text, title: text });
const doc = Object.assign(new EventTarget(), { hidden: false });
const FRAME_MS = 16;
beforeEach(() => {
  vi.useFakeTimers();
  doc.hidden = false;
  vi.stubGlobal('document', doc);
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => setTimeout(run, FRAME_MS));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const settle = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Longer than one background turn, shorter than any refresh. */
const TURNS_MS = 1_000;

function setup() {
  return createRoot((dispose) => {
    const [view, setView] = createSignal<View>('overview');
    const [key, setKey] = createSignal('a');
    const [pending, setPending] = createSignal(true);
    const [figure, setFigure] = createSignal<Figure | null>();
    const ready = { key: () => '', pending: () => false };
    const panes = createViewPanes<View>(view, { overview: ready, waste: { key, pending, figure }, evals: ready });
    const seen = createHeld(() => panes.live('waste'), key);
    return { panes, setView, setKey, setPending, setFigure, seen, dispose };
  });
}

it('builds closed views one at a time after the open one, and marks a figure from other filters stale', async () => {
  const t = setup();
  expect([t.panes.mounted('overview'), t.panes.mounted('waste')]).toEqual([true, false]);
  await settle(PANE_DELAY_MS);
  expect([t.panes.state('waste'), t.panes.live('waste'), t.panes.mounted('evals')]).toEqual(['warming', true, false]);
  t.setFigure(fig('one')); t.setPending(false);
  await settle(TURNS_MS);
  expect([t.panes.state('waste'), t.panes.live('waste'), t.panes.mounted('evals')]).toEqual(['parked', false, true]);
  expect(t.panes.figure('waste')).toEqual({ figure: fig('one'), stale: false });

  t.setKey('b');
  expect(t.panes.figure('waste')).toEqual({ figure: fig('one'), stale: true });
  expect(t.seen()).toBe('a');
  await settle(PANE_DELAY_MS + TURNS_MS);
  expect(t.panes.figure('waste')?.stale).toBe(false);
  expect(t.seen()).toBe('b');
  t.dispose();
});

it('keeps the initial deadline across switches but waits for the new foreground report', async () => {
  const t = setup();
  await settle(PANE_DELAY_MS / 2);
  t.setView('waste');
  await settle(PANE_DELAY_MS / 2);
  expect(t.panes.mounted('evals')).toBe(false);
  t.setPending(false);
  await settle(0);
  expect(t.panes.state('evals')).toBe('warming');
  t.dispose();
});

it('keeps a warming report subscribed when it becomes the open view', async () => {
  const t = setup();
  const loads = vi.fn();
  const stop = createRoot(dispose => {
    createEffect(() => { if (t.panes.live('waste')) loads(); });
    return dispose;
  });
  await settle(PANE_DELAY_MS);
  expect(loads).toHaveBeenCalledTimes(1);
  t.setView('waste');
  expect(t.panes.live('waste')).toBe(true);
  await settle(FRAME_MS + 1);
  expect(loads).toHaveBeenCalledTimes(1);
  stop();
  t.dispose();
});

it('shows a kept view at once and lets it catch up only after that paint', async () => {
  const t = setup();
  t.setPending(false);
  await settle(PANE_DELAY_MS + TURNS_MS);
  t.setKey('b');
  t.setView('waste');
  expect([t.panes.state('waste'), t.panes.state('overview')]).toEqual(['shown', 'parked']);
  expect([t.panes.live('waste'), t.seen()]).toEqual([false, 'a']);
  await settle(FRAME_MS + 1);
  expect([t.panes.live('waste'), t.seen()]).toEqual([true, 'b']);
  t.dispose();
});

it('loads a view opened before it was built without waiting', () => {
  const t = setup();
  t.setView('waste');
  expect([t.panes.mounted('waste'), t.panes.live('waste'), t.seen()]).toEqual([true, true, 'a']);
  t.dispose();
});

it.each(['click', 'background'])('supplies held inputs during a synchronous first mount by %s', async (path) => {
  const t = setup();
  const mount = vi.fn();
  const dispose = createRoot((end) => {
    createComputed(() => { if (t.panes.mounted('waste')) mount(untrack(t.seen)); });
    return end;
  });
  t.setKey('latest');
  if (path === 'click') t.setView('waste');
  else await settle(PANE_DELAY_MS);
  expect(mount).toHaveBeenCalledWith('latest');
  dispose();
  t.dispose();
});

it('refreshes closed views on traffic after five minutes, never while hidden', async () => {
  const t = setup();
  const turns = vi.fn();
  t.setPending(false);
  await settle(PANE_DELAY_MS + TURNS_MS);
  const unwatch = createRoot((dispose) => { createEffect(() => { if (t.panes.state('waste') === 'warming') turns(); }); return dispose; });
  await settle(PANE_REFRESH_MS * 2);
  expect(turns).not.toHaveBeenCalled();
  doc.hidden = true;
  setVersion((n) => n + 1);
  await settle(PANE_REFRESH_MS);
  expect(turns).not.toHaveBeenCalled();
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  await settle(TURNS_MS);
  expect(turns).toHaveBeenCalled();
  unwatch();
  t.dispose();
});

it('drops background work when a view opens, until that view has loaded', async () => {
  const t = setup();
  await settle(PANE_DELAY_MS);
  expect(t.panes.state('waste')).toBe('warming');
  t.setView('evals');
  await settle(0);
  expect([t.panes.live('evals'), t.panes.live('waste')]).toEqual([true, false]);
  t.setView('waste');
  await settle(PANE_DELAY_MS + TURNS_MS);
  expect([t.panes.live('waste'), t.panes.state('evals')]).toEqual([true, 'parked']);
  t.setPending(false);
  t.setView('evals');
  t.setKey('b');
  await settle(PANE_DELAY_MS + TURNS_MS);
  expect(t.seen()).toBe('b');
  t.dispose();
});

it('moves on from a report that never answers', async () => {
  const t = setup();
  await settle(PANE_DELAY_MS + TURN_LIMIT_MS + TURNS_MS);
  expect([t.panes.state('waste'), t.panes.mounted('evals')]).toEqual(['parked', true]);
  t.dispose();
});

it('avoids forcing a layout for views that stay at the top', () => {
  const write = vi.fn();
  const page = { get scrollTop() { return 0; }, set scrollTop(value: number) { write(value); } };
  const { setView, dispose } = createRoot((end) => {
    const [view, set] = createSignal<View>('overview');
    createViewScroll(view, () => page as Element);
    return { setView: set, dispose: end };
  });
  setView('waste');
  setView('overview');
  expect(write).not.toHaveBeenCalled();
  dispose();
});

it('opens each view where it was left, and a new one at the top', async () => {
  const page = { scrollTop: 0 };
  const { setView, dispose } = createRoot((end) => {
    const [view, set] = createSignal<View>('overview');
    createViewScroll(view, () => page as Element);
    return { setView: set, dispose: end };
  });
  page.scrollTop = 300;
  setView('waste');
  expect(page.scrollTop).toBe(0);
  page.scrollTop = 40;
  setView('overview');
  expect(page.scrollTop).toBe(300);
  setView('waste');
  expect(page.scrollTop).toBe(40);
  dispose();
});

it('leaves the open view alone while closed ones take their turns', async () => {
  const t = setup();
  const runs = vi.fn();
  const unwatch = createRoot((dispose) => { createEffect(() => { if (t.panes.live('overview')) runs(); }); return dispose; });
  t.setPending(false);
  await settle(PANE_DELAY_MS + TURNS_MS);
  expect(t.panes.mounted('evals')).toBe(true);
  expect(runs).toHaveBeenCalledTimes(1);
  unwatch();
  t.dispose();
});

it('keeps a figure stale when its view closes before the new report lands', async () => {
  const t = setup();
  t.setFigure(fig('one')); t.setPending(false);
  await settle(PANE_DELAY_MS + TURNS_MS);
  // As a report does: it starts loading in an effect that follows the view going live.
  const report = createRoot((dispose) => { createEffect(() => { if (t.panes.live('waste') && t.seen() === 'b') t.setPending(true); }); return dispose; });
  t.setKey('b');
  t.setView('waste');
  await settle(FRAME_MS * 2);
  t.setView('evals');
  await settle(0);
  expect(t.panes.figure('waste')).toEqual({ figure: fig('one'), stale: true });
  report();
  t.dispose();
});
