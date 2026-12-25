import { createRoot, createSignal } from 'solid-js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TraceAttemptPage, TraceNode, TracePage, TraceQuery } from '@shared/sessionTrace';
import type { TraceResult } from './traceList';
import type { TraceWindow } from './traceViewQuery';

const [version, setVersion] = createSignal(0);
vi.mock('../store', () => ({ liveActivityVersion: () => version() }));
const { createTraceList, QUERY_DEBOUNCE_MS } = await import('./traceList');

const node = (id: string, attempts = 1) => ({ id, metrics: { attempts } }) as TraceNode;
interface Read { q: TraceQuery; answer: (nodes: TraceNode[], next?: string) => Promise<void>; fail: () => Promise<void> }
let reads: Read[], attemptReads: string[], reset: () => void;
const flush = async () => { await vi.advanceTimersByTimeAsync(0); };

beforeEach(() => {
  vi.useFakeTimers();
  reads = []; attemptReads = [];
  vi.stubGlobal('window', { api: {
    traceQuery: (q: TraceQuery) => new Promise<TracePage>((resolve, reject) => {
      const coverage = { from: q.from!, to: q.to!, source: q.source!, scanned: 1, limit: 5, limited: false, rejected: 0 };
      reads.push({
        q,
        answer: (nodes, next) => { resolve({ nodes, total: nodes.length, more: !!next, next: next ?? null, coverage }); return flush(); },
        fail: () => { reject(new Error('gone')); return flush(); },
      });
    }),
    traceAttempts: async (q: { nodeId: string; from: string; to: string }): Promise<TraceAttemptPage> => {
      attemptReads.push(q.nodeId);
      return { attempts: [], more: false, next: null, from: q.from, to: q.to };
    },
    onActivityReset: (run: () => void) => { reset = run; return () => {}; },
  } });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const frame = (range: TraceWindow['range']): TraceWindow => ({ range, custom: { from: '2026-01-01', to: '2026-01-02' } });
function setup(first: TraceQuery) {
  return createRoot((dispose) => {
    const [active, setActive] = createSignal(true);
    const [query, setQuery] = createSignal(first);
    const [window, setWindow] = createSignal(frame('7d'));
    const results: (TraceResult | null | undefined)[] = [], pending: boolean[] = [];
    const list = createTraceList({ active, query, window, onResult: (r) => results.push(r), onPending: (p) => pending.push(p) });
    return { list, results, pending, setActive, setQuery, setWindow, dispose };
  });
}
const span = (q: TraceQuery) => [q.from, q.to];

it('closes an open branch that left the time frame while the tab was closed', async () => {
  const t = setup({ source: 'all' });
  await reads[0]!.answer([node('session:a')]);
  t.list.choose(node('session:a')); t.list.setInspected('trace-1');
  await flush();
  t.setActive(false); setVersion((v) => v + 1); t.setActive(true);
  await reads[1]!.answer([]);
  expect(reads[2]!.q).toMatchObject({ nodeId: 'session:a', from: reads[1]!.q.from, to: reads[1]!.q.to });
  await reads[2]!.answer([]);
  expect([t.list.selected(), t.list.inspected(), t.list.attempts()]).toEqual([undefined, undefined, []]);
  t.dispose();
});

it('keeps an open branch that is only past the first page, with its new counts', async () => {
  const t = setup({ source: 'all' });
  await reads[0]!.answer([node('session:a')]);
  t.list.choose(node('session:a')); t.list.setInspected('trace-1');
  await flush();
  reset();
  await reads[1]!.answer([node('session:b')]);
  await reads[2]!.answer([node('session:a', 9)]);
  expect([t.list.selected()?.metrics.attempts, t.list.inspected(), attemptReads]).toEqual([9, 'trace-1', ['session:a', 'session:a']]);
  t.dispose();
});

it('leaves a branch chosen during a reload alone', async () => {
  const t = setup({ source: 'all' });
  await reads[0]!.answer([node('session:a'), node('session:b')]);
  t.list.choose(node('session:a'));
  reset();
  await reads[1]!.answer([node('session:b')]);
  t.list.choose(node('session:b'));
  await reads[2]!.answer([]);
  expect(t.list.selected()?.id).toBe('session:b');
  t.dispose();
});

it('stays pending until a narrowed list has one count of the same time frame', async () => {
  const t = setup({ source: 'all', text: 'x' });
  await reads[0]!.answer([node('session:a')]);
  await reads[1]!.answer([node('session:a'), node('session:b')]);
  expect(t.results.at(-1)?.every?.total).toBe(2);

  t.setWindow(frame('30d'));
  expect([t.results.at(-1), reads.length]).toEqual([undefined, 3]);
  await reads[2]!.answer([node('session:a')]);
  expect([t.results.at(-1), reads.length, reads[3]!.q.text]).toEqual([undefined, 4, undefined]);
  expect(span(reads[3]!.q)).toEqual(span(reads[2]!.q));
  await reads[3]!.fail();
  expect(t.results.at(-1)).toMatchObject({ page: { total: 1 }, every: null });
  t.dispose();
});

it('is pending through a reload and its count, keeping the last result meanwhile', async () => {
  const t = setup({ source: 'all', text: 'x' });
  await reads[0]!.answer([node('session:a')]);
  await reads[1]!.answer([node('session:a')]);
  expect(t.pending.at(-1)).toBe(false);
  const before = t.results.length;
  t.setActive(false); setVersion((v) => v + 1); t.setActive(true);
  expect(t.pending.at(-1)).toBe(true);
  await reads[2]!.answer([node('session:a')]);
  expect([t.pending.at(-1), t.results.length]).toEqual([true, before]);
  await reads[3]!.answer([node('session:a'), node('session:b')]);
  expect([t.pending.at(-1), t.results.length, t.results.at(-1)?.every?.total]).toEqual([false, before + 1, 2]);

  reset();
  expect(t.pending.at(-1)).toBe(true);
  await reads[4]!.fail();
  expect([t.pending.at(-1), t.results.at(-1)]).toEqual([false, null]);
  t.dispose();
});

it('still catches up on reopening after Load more, which reads the old time frame', async () => {
  const t = setup({ source: 'all' });
  await reads[0]!.answer([node('session:a')], 'cursor');
  setVersion((v) => v + 1);
  t.list.loadMore();
  await reads[1]!.answer([node('session:b')]);
  t.setActive(false); t.setActive(true);
  expect([reads.length, reads[2]?.q.before]).toEqual([3, undefined]);
  t.dispose();
});

it.each(['old page first', 'new page first'])('catches up on reopening while Load more runs: %s', async (order) => {
  const t = setup({ source: 'all' });
  await reads[0]!.answer([node('session:a')], 'cursor');
  t.list.loadMore();
  t.setActive(false); setVersion((v) => v + 1); t.setActive(true);
  expect([reads.length, reads[2]?.q.before]).toEqual([3, undefined]);
  const old = () => reads[1]!.answer([node('session:old')]), fresh = () => reads[2]!.answer([node('session:new')]);
  if (order === 'old page first') { await old(); await fresh(); } else { await fresh(); await old(); }
  expect([t.list.nodes().map((n) => n.id), t.list.busy(), t.pending.at(-1)]).toEqual([['session:new'], false, false]);
  t.dispose();
});

it('replaces a first page that started before the newest activity, and only that one', async () => {
  const t = setup({ source: 'all' });
  t.setActive(false); t.setActive(true);
  expect(reads.length).toBe(1);
  t.setActive(false); setVersion((v) => v + 1); t.setActive(true);
  expect(reads.length).toBe(2);
  await reads[1]!.answer([node('session:new')]);
  await reads[0]!.answer([]);
  expect(t.list.nodes().map((n) => n.id)).toEqual(['session:new']);
  t.dispose();
});

it('reads once when reopening finds a search still settling', async () => {
  const t = setup({ source: 'all' });
  await reads[0]!.answer([node('session:a')]);
  t.setActive(false); setVersion((v) => v + 1);
  t.setQuery({ source: 'all', text: 'x' }); t.setActive(true);
  await vi.advanceTimersByTimeAsync(QUERY_DEBOUNCE_MS);
  expect(reads.slice(1).map((r) => r.q.text)).toEqual(['x']);
  t.dispose();
});

it.each(['reopening', 'a reset'])('leaves a settling search to read once after %s with new activity', async (cause) => {
  const t = setup({ source: 'all' });
  await reads[0]!.answer([node('session:a')]);
  t.setQuery({ source: 'all', text: 'x' });
  setVersion((v) => v + 1);
  if (cause === 'a reset') reset(); else { t.setActive(false); t.setActive(true); }
  expect(reads.length).toBe(1);
  await vi.advanceTimersByTimeAsync(QUERY_DEBOUNCE_MS);
  await reads[1]!.answer([node('session:a')]);
  await reads[2]!.answer([node('session:a')]);
  expect([reads.length, t.pending.at(-1)]).toEqual([3, false]);
  reset();
  expect(reads.length).toBe(4);
  t.dispose();
});

it('tries a failed list or count again on reopening', async () => {
  const t = setup({ source: 'all', text: 'x' });
  await reads[0]!.fail();
  t.setActive(false); t.setActive(true);
  expect(reads.length).toBe(2);
  await reads[1]!.answer([node('session:a')]);
  await reads[2]!.fail();
  t.setActive(false); t.setActive(true);
  expect(reads.length).toBe(4);
  t.dispose();
});

it('ignores a count that a reload overtook', async () => {
  const t = setup({ source: 'all', text: 'x' });
  await reads[0]!.answer([node('session:a')]);
  reset();
  await reads[1]!.answer([node('session:a')]);
  expect([t.pending.at(-1), t.results.at(-1)]).toEqual([true, undefined]);
  await reads[2]!.answer([node('session:a')]);
  await reads[3]!.answer([node('session:a'), node('session:b')]);
  expect([t.pending.at(-1), t.results.at(-1)?.every?.total]).toEqual([false, 2]);
  t.dispose();
});

it('drops the count of a query that was replaced', async () => {
  const t = setup({ source: 'all', text: 'x' });
  await reads[0]!.answer([node('session:a')]);
  t.setQuery({ source: 'all', text: undefined });
  await reads[1]!.answer([node('session:a')]);
  expect(t.results.at(-1)).toBeUndefined();
  await vi.advanceTimersByTimeAsync(QUERY_DEBOUNCE_MS);
  await reads[2]!.answer([node('session:a'), node('session:b')]);
  expect([t.results.at(-1)?.every?.total, reads.length]).toEqual([2, 3]);
  t.dispose();
});
