import { createRoot, createSignal } from 'solid-js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { emptyCounts } from '@shared/activityCounts';
import type { WasteReport } from '@shared/activityWaste';
import type { EvalCaseSummary } from '@shared/evalCase';
import type { PlanValueReport } from '@shared/planValue';
import type { ThinkingReport } from '@shared/thinking';
import type { ActivityBucket } from '@shared/types';
import type { TraceCoverage } from '@shared/sessionTrace';
import { bucketFigures, evalsFigure, plansFigure, tabUsd, thinkingFigure, tracesFigure, wasteFigure, type Figure } from './viewFigures';

const [version, setVersion] = createSignal(0);
vi.mock('../store', () => ({ liveActivityVersion: () => version() }));
const { createViewFigures, FIGURE_DELAY_MS, FIGURE_REFRESH_MS } = await import('./viewFigureLoader');

const waste = (cold: number, total: number) => ({ requests: 1, totalCostUsd: total, coldMisses: { total: { requests: 1, costUsd: cold } } }) as WasteReport;
const plans = (...multiples: (number | null)[]) => ({ groups: [{ rows: multiples.map((valueMultiple) => ({ valueMultiple })) }] }) as unknown as PlanValueReport;
const evalCase = (comparison?: 'pass' | 'fail' | 'not-evaluated') => ({ replay: comparison && { comparison } }) as EvalCaseSummary;

it('keeps dollar figures short', () => {
  expect([tabUsd(38_338), tabUsd(412.4), tabUsd(4.12)]).toEqual(['$38.3K', '$412', '$4.12']);
});

it('draws the cost trend from the priced requests its figure counts', () => {
  const hour = 3_600_000;
  const from = new Date(2026, 0, 5, 9).getTime();
  const row = (n: number, requests: number, unpricedRequests: number, costUsd: number): ActivityBucket => ({
    ...emptyCounts(), start: from + n * hour, wholeDay: false, provider: 'claude', authIndex: 'a', model: 'm', client: null, requests, unpricedRequests, costUsd,
  });
  const rows = [row(0, 2, 0, 1), row(1, 2, 1, 3), row(2, 1, 0, 2)];
  const read = (r: ActivityBucket[]) => bucketFigures(r, { accounts: null, clients: null }, { from, to: from + 3 * hour - 1 }).overview;
  expect(read(rows)).toMatchObject({ text: '$6.00', line: 'M0 95L50 5L100 50' });
  expect(read([rows[0]!, row(1, 1, 1, 0), rows[2]!]).line).toBe('');
});

it('warns about waste only from 5% of spend', () => {
  expect(wasteFigure(waste(4.99, 100)).warn).toBe(false);
  expect(wasteFigure(waste(5, 100))).toEqual({ text: '$5.00', title: '$5.00 on cold cache misses, 5.0% of spend', warn: true });
  expect(wasteFigure(null).text).toBe('—');
});

it('counts plans over those with a value', () => {
  expect(plansFigure(plans(2, 1, 0.5, null)).text).toBe('2 of 3');
  expect(plansFigure(plans(null)).text).toBe('—');
});

it('marks a capped session count as a floor', () => {
  const coverage = { limited: true, limit: 5000 } as TraceCoverage;
  expect(tracesFigure({ total: 1204, coverage })).toEqual({ text: '1,204+', title: '1,204 sessions traced in the newest 5,000 requests' });
  expect(tracesFigure({ total: 1, coverage: { ...coverage, limited: false } }).text).toBe('1');
});

it('weighs thinking by cost', () => {
  const report = { settings: [{ costUsd: 90, thinkingCostUsd: 30 }, { costUsd: 10, thinkingCostUsd: 1 }] } as ThinkingReport;
  expect(thinkingFigure(report).text).toBe('31%');
  expect(thinkingFigure({ settings: [] } as unknown as ThinkingReport).text).toBe('—');
});

it('scores evals over replayed cases, else counts cases', () => {
  expect(evalsFigure([evalCase('pass'), evalCase('fail'), evalCase('not-evaluated'), evalCase()]).text).toBe('1 of 2');
  expect(evalsFigure([evalCase()]).text).toBe('1');
  expect(evalsFigure([]).text).toBe('—');
});

const fig = (text: string): Figure => ({ text, title: text });
const doc = Object.assign(new EventTarget(), { hidden: false });
beforeEach(() => { vi.useFakeTimers(); doc.hidden = false; vi.stubGlobal('document', doc); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const settle = (ms: number) => vi.advanceTimersByTimeAsync(ms);

it('loads closed tabs one at a time, after the open tab, and reloads on a new key', async () => {
  const [view, setView] = createSignal<'overview' | 'waste' | 'evals'>('overview');
  const [key, setKey] = createSignal('a');
  const [report, setReport] = createSignal<Figure>();
  let finish: ((f: Figure) => void) | undefined;
  const loadWaste = vi.fn(() => new Promise<Figure>((resolve) => { finish = resolve; }));
  const loadEvals = vi.fn(async () => fig('evals'));
  const { figure, dispose } = createRoot((done) => ({
    figure: createViewFigures<'overview' | 'waste' | 'evals'>(view, { waste: { key, load: loadWaste, live: report }, evals: { key: () => '', load: loadEvals } }),
    dispose: done,
  }));
  expect(loadWaste).not.toHaveBeenCalled();
  await settle(FIGURE_DELAY_MS);
  expect(loadWaste).toHaveBeenCalledTimes(1);
  expect(loadEvals).not.toHaveBeenCalled();
  finish!(fig('one'));
  await settle(0);
  expect(loadEvals).toHaveBeenCalledTimes(1);
  expect(figure('waste')).toEqual({ figure: fig('one'), stale: false });

  setKey('b');
  expect(figure('waste')).toEqual({ figure: fig('one'), stale: true });
  setView('waste');
  await settle(FIGURE_DELAY_MS);
  expect(loadWaste).toHaveBeenCalledTimes(1);
  setReport(fig('live'));
  expect(figure('waste')).toEqual({ figure: fig('live'), stale: false });

  setView('overview');
  await settle(FIGURE_DELAY_MS);
  expect(loadWaste).toHaveBeenCalledTimes(2);
  dispose();
});

it('refreshes on traffic after five minutes, never while hidden, and shows a failure as null', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const load = vi.fn(async () => fig('x'));
  const { figure, dispose } = createRoot((done) => ({
    figure: createViewFigures<'overview' | 'drift'>(() => 'overview', { drift: { key: () => '', load } }), dispose: done,
  }));
  await settle(FIGURE_DELAY_MS);
  await settle(FIGURE_REFRESH_MS * 2);
  expect(load).toHaveBeenCalledTimes(1);

  doc.hidden = true;
  setVersion((n) => n + 1);
  await settle(FIGURE_REFRESH_MS);
  expect(load).toHaveBeenCalledTimes(1);
  load.mockRejectedValueOnce(new Error('nope'));
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  await settle(0);
  expect(load).toHaveBeenCalledTimes(2);
  expect(figure('drift')).toEqual({ figure: null, stale: false });
  expect(error).toHaveBeenCalledOnce();
  dispose();
  error.mockRestore();
});
