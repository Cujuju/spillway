import { existsSync, readFileSync } from 'node:fs';
import type { HistorySample, ObservedSpan, UsageSnapshot, WindowSummary } from '@shared/types';
import { HISTORY_SAMPLE_SPACING_MS, isFirstReboundSample, isStaleObservation, missedReadingGapMs, resetBetween, samplePlan, windowObservationMs } from '@shared/usageWindows';
import { activityStorage, appPaths } from './paths';
import { getSettings, writeFileAtomic } from './settingsStore';
import { planAccounts } from './planAccounts';
import { HISTORY_RETENTION_MS } from './historyMerge';
import { foldObserved, foldSample, pruneObserved, pruneSummaries } from './windowSummaries';

const MS_PER_SECOND = 1000;

/** The newest point changes every poll; saving at the spacing bounds writes, and quit flushes it. */
const SAVE_DELAY_MS = HISTORY_SAMPLE_SPACING_MS;

/** Expects a snapshot rolled past its resets, so a window that reset reads zero. */
export function toSample(snapshot: UsageSnapshot): HistorySample {
  const used: HistorySample['used'] = {};
  const resets: NonNullable<HistorySample['resets']> = {};
  const observed: NonNullable<HistorySample['observed']> = {};
  const plans: NonNullable<HistorySample['plans']> = {};
  for (const c of snapshot.credentials) {
    if (c.plan) plans[c.id] = `${c.plan.tier}:${c.plan.multiplier ?? ''}`;
    for (const w of c.windows) {
      if (w.usedPercent === null) continue;
      (used[c.id] ??= {})[w.key] = w.usedPercent;
      if (w.resetsAt) {
        const resetAt = Date.parse(w.resetsAt);
        if (Number.isFinite(resetAt)) (resets[c.id] ??= {})[w.key] = resetAt;
      }
      const obsAt = windowObservationMs(c, w);
      if (Number.isFinite(obsAt)) (observed[c.id] ??= {})[w.key] = obsAt;
    }
  }
  const accounts = planAccounts(snapshot.credentials);
  return { at: snapshot.fetchedAt, used, resets,
    ...(Object.keys(observed).length ? { observed } : {}),
    ...(Object.keys(plans).length ? { plans } : {}),
    ...(Object.keys(accounts).length ? { accounts } : {}) };
}

/** True when any window dropped, passed its reset, or cleared its reset timestamp; both sides of it must be kept. */
function hasReset(prev: HistorySample, next: HistorySample): boolean {
  for (const [id, windows] of Object.entries(next.used)) {
    for (const [key, value] of Object.entries(windows)) {
      const before = prev.used[id]?.[key];
      const clearedReset = prev.resets?.[id]?.[key] !== undefined && next.resets?.[id]?.[key] === undefined;
      if (before !== undefined && (value < before || clearedReset || resetBetween(prev, next, id, key))) return true;
    }
  }
  return false;
}

/** Carries forward `prev`'s fresher window reading and plan when `next` reports an older `observedAt`. */
function keepFresherObservations(prev: HistorySample | undefined, next: HistorySample): HistorySample {
  if (!prev?.observed || !next.observed) return next;
  let changed = false;
  const used: HistorySample['used'] = {};
  for (const [id, wins] of Object.entries(next.used)) used[id] = { ...wins };
  const resets: NonNullable<HistorySample['resets']> = {};
  if (next.resets) for (const [id, wins] of Object.entries(next.resets)) resets[id] = { ...wins };
  const observed: NonNullable<HistorySample['observed']> = {};
  for (const [id, wins] of Object.entries(next.observed)) observed[id] = { ...wins };
  const windowPlans: NonNullable<HistorySample['windowPlans']> = {};
  if (next.windowPlans) for (const [id, wins] of Object.entries(next.windowPlans)) windowPlans[id] = { ...wins };

  for (const [id, wins] of Object.entries(next.observed)) {
    for (const [key, nextObs] of Object.entries(wins)) {
      const prevObs = prev.observed[id]?.[key];
      if (!isStaleObservation(prevObs, nextObs)) continue;
      changed = true;
      observed[id]![key] = prevObs!;
      const prevUsed = prev.used[id]?.[key];
      if (prevUsed !== undefined) (used[id] ??= {})[key] = prevUsed;
      const prevReset = prev.resets?.[id]?.[key];
      if (prevReset !== undefined) (resets[id] ??= {})[key] = prevReset;
      else if (resets[id]) delete resets[id]![key];
      const prevPlan = samplePlan(prev, id, key);
      if (prevPlan !== next.plans?.[id]) (windowPlans[id] ??= {})[key] = prevPlan ?? '';
    }
  }
  if (!changed) return next;
  return {
    ...next,
    used,
    ...(Object.keys(resets).length ? { resets } : {}),
    observed,
    ...(Object.keys(windowPlans).length ? { windowPlans } : {}),
  };
}

/** Appends `next` and trims past retention; replaces `last` only when within spacing and no reset or first rebound borders it. */
export function appendSample(samples: HistorySample[], next: HistorySample, now = Date.parse(next.at)): HistorySample[] {
  const last = samples.at(-1);
  const anchor = samples.at(-2);
  const sanitized = keepFresherObservations(last, next);
  const provisional = last && anchor && Date.parse(last.at) - Date.parse(anchor.at) < HISTORY_SAMPLE_SPACING_MS;
  const preserveLast = !provisional || hasReset(anchor, last) || hasReset(last, sanitized) || isFirstReboundSample(samples);
  const out = preserveLast ? [...samples, sanitized] : [...samples.slice(0, -1), sanitized];
  const cutoff = now - HISTORY_RETENTION_MS;
  const firstKept = out.findIndex((s) => Date.parse(s.at) >= cutoff);
  return firstKept <= 0 ? out : out.slice(firstKept);
}

const isWindowSummary = (s: Partial<WindowSummary> | null): s is WindowSummary =>
  typeof s?.credentialId === 'string' && typeof s.key === 'string' && typeof s.resetAt === 'number' && typeof s.peak === 'number' && s.endedAt !== undefined;
const isObservedSpan = (s: Partial<ObservedSpan> | null): s is ObservedSpan =>
  typeof s?.credentialId === 'string' && typeof s.key === 'string' && typeof s.from === 'number' && typeof s.to === 'number';

/** Reads a stored list; with no file yet, rebuilds it from the samples still held. */
function loadList<T>(file: string, isItem: (x: Partial<T> | null) => x is T, rebuild: () => T[]): T[] {
  try {
    if (!existsSync(file)) return rebuild();
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(raw) ? raw.filter(isItem) : [];
  } catch (err) {
    console.error(`[history] unreadable ${file}, starting empty:`, err);
    return [];
  }
}

const maxReadingGapMs = () => missedReadingGapMs(getSettings().dashboard.refreshIntervalSeconds * MS_PER_SECOND);

class HistoryStore {
  private samples: HistorySample[] | null = null;
  private windowSummaries: WindowSummary[] | null = null;
  private observedSpans: ObservedSpan[] | null = null;
  private saveTimer: NodeJS.Timeout | null = null;

  all(): HistorySample[] {
    if (this.samples) return this.samples;
    try {
      const raw = existsSync(appPaths.historyFile) ? JSON.parse(readFileSync(appPaths.historyFile, 'utf8')) : [];
      this.samples = Array.isArray(raw) ? raw.filter((s): s is HistorySample => typeof s?.at === 'string' && typeof s?.used === 'object') : [];
    } catch (err) {
      console.error('[history] unreadable, starting empty:', err);
      this.samples = [];
    }
    return this.samples;
  }

  summaries(): WindowSummary[] {
    this.windowSummaries ??= loadList(appPaths.windowSummariesFile, isWindowSummary, () => {
      const all = this.all();
      return all.reduce((acc, s, i) => foldSample(acc, s, all[i - 1]), [] as WindowSummary[]);
    });
    return this.windowSummaries;
  }

  observed(): ObservedSpan[] {
    this.observedSpans ??= loadList(appPaths.observedSpansFile, isObservedSpan, () => {
      const maxGapMs = maxReadingGapMs();
      return this.all().reduce((spans: ObservedSpan[], s) => foldObserved(spans, s, maxGapMs), []);
    });
    return this.observedSpans;
  }

  add(snapshot: UsageSnapshot): void {
    const before = this.all();
    const next = keepFresherObservations(before.at(-1), toSample(snapshot));
    const now = Date.parse(snapshot.fetchedAt);
    this.windowSummaries = pruneSummaries(foldSample(this.summaries(), next, before.at(-1)), now);
    this.observedSpans = pruneObserved(foldObserved(this.observed(), next, maxReadingGapMs()), now);
    this.samples = appendSample(before, next);
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      try { this.flush(); } catch (error) { console.error('[history] could not save:', error); }
    }, SAVE_DELAY_MS);
  }

  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.samples || this.windowSummaries || this.observedSpans) activityStorage().verifyActive();
    if (this.samples) writeFileAtomic(appPaths.historyFile, JSON.stringify(this.samples));
    if (this.windowSummaries) writeFileAtomic(appPaths.windowSummariesFile, JSON.stringify(this.windowSummaries));
    if (this.observedSpans) writeFileAtomic(appPaths.observedSpansFile, JSON.stringify(this.observedSpans));
  }

  clear(): void {
    this.samples = [];
    this.windowSummaries = [];
    this.observedSpans = [];
    this.flush();
  }
}

export const history = new HistoryStore();
