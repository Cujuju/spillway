import type { Credential, HistorySample, WindowSummary } from '@shared/types';
import { sameReset, windowEnd } from '@shared/usageWindows';
import type { AccountShare } from './poolCapacity';
import { consumed } from './poolHistory';
import { FLAT_RHYTHM, localOffset, weightedHours, type RhythmProfile, type TimezoneOffset } from './rhythmProfile';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Recent short-window burn loses an e-fold of influence after a quarter window without an increase. */
const SHORT_WINDOW_PERSISTENCE_SHARE = 1 / 4;
const FULL = 100;
/** Prior exposure scales with window length, damping tiny early weekly changes. */
const PRIOR_WINDOW_SHARE = 0.1;
/** Recent finished windows adapt to changing workloads without retaining ancient habits. */
const PRIOR_WINDOWS = 5;

/** Taper only when multiple in-window observations agree with the current quota snapshot. */
function shortWindowPersistence(
  history: HistorySample[], credentialId: string, key: string, resetAt: number, duration: number, used: number,
): number {
  const start = resetAt - duration;
  let lastChangedAt = start;
  let lastSampleAt = -Infinity;
  let observations = 0;
  let previousUsed = 0;
  for (const sample of history) {
    const at = Date.parse(sample.at);
    const sampleReset = sample.resets?.[credentialId]?.[key];
    if (at < start || at <= lastSampleAt || (sampleReset !== undefined && !sameReset(sampleReset, resetAt))) continue;
    const nextUsed = sample.used[credentialId]![key]!;
    if (nextUsed !== previousUsed) lastChangedAt = at;
    previousUsed = nextUsed;
    lastSampleAt = at;
    observations++;
  }
  if (observations < 2 || previousUsed !== used) return 1;
  return Math.exp(-Math.max(0, lastSampleAt - lastChangedAt) / (duration * SHORT_WINDOW_PERSISTENCE_SHARE));
}

/** Pool finished-window usage and exposure so a brief burst cannot dominate the prior. */
function finishedWindowRate(
  summaries: WindowSummary[], duration: number, profile: RhythmProfile, offset: TimezoneOffset,
): number | null {
  if (!(duration > 0)) return null;
  let used = 0;
  let hours = 0;
  for (const s of summaries) {
    const span = weightedHours(s.resetAt - duration, s.exhaustedAt ?? windowEnd(s), profile, offset);
    if (!(span > 0)) continue;
    used += Math.min(FULL, Math.max(0, s.peak));
    hours += span;
  }
  return hours > 0 ? used / hours : null;
}

/** Current-window use plus a historical prior, in pool percent per average-weight hour; null without evidence. */
export function forecastRate(
  samples: HistorySample[], summaries: WindowSummary[], credentials: Credential[], key: string,
  shares: Map<string, AccountShare>, now: number, lookbackHours: number,
  profile: RhythmProfile = FLAT_RHYTHM, offset: TimezoneOffset = localOffset,
): number | null {
  let total = 0;
  let observed = false;
  for (const c of credentials) {
    const share = shares.get(c.id);
    if (!share) continue;
    const window = c.windows.find((w) => w.key === key);
    const duration = window?.durationMs ?? 0;
    const finished = summaries.filter((s) => s.credentialId === c.id && s.key === key && windowEnd(s) <= now)
      .sort((a, b) => windowEnd(b) - windowEnd(a)).slice(0, PRIOR_WINDOWS);
    const history = samples.filter((s) => Date.parse(s.at) >= now - lookbackHours * HOUR_MS
      && Date.parse(s.at) <= now && s.used[c.id]?.[key] !== undefined);
    const resetAt = window?.resetsAt ? Date.parse(window.resetsAt) : NaN;
    const start = resetAt - duration;
    const elapsed = duration > 0 && Number.isFinite(resetAt) ? weightedHours(start, now, profile, offset) : 0;
    const used = window?.usedPercent;
    const shortWindow = duration < DAY_MS;
    // A short window can start burning late. Zero use gives no session pace to extrapolate.
    const hasCurrentPace = used != null && elapsed > 0 && (!shortWindow || used !== 0);
    let baseline = finishedWindowRate(finished, duration, profile, offset);
    if (baseline === null) {
      // The current pace already includes usage from this window (match reset tolerance for clock/reset jitter).
      const past = hasCurrentPace ? history.filter((s) => {
        const sr = s.resets?.[c.id]?.[key];
        return Date.parse(s.at) < start && !(sr !== undefined && Number.isFinite(resetAt) && sameReset(sr, resetAt));
      }) : history;
      const hours = past.length >= 2 ? weightedHours(Date.parse(past[0]!.at), Date.parse(past.at(-1)!.at), profile, offset) : 0;
      if (hours > 0) baseline = consumed(past, [c.id], key) / hours;
    }
    if (baseline !== null || used != null) observed = true;
    if (!hasCurrentPace) {
      total += share.share * (baseline ?? 0);
      continue;
    }
    const exposure = baseline !== null ? duration / HOUR_MS * PRIOR_WINDOW_SHARE : 0;
    const rate = (used + (baseline ?? 0) * exposure) / (elapsed + exposure);
    // A capped window cannot reveal a pause.
    const persistence = shortWindow && used > 0 && used < FULL
      ? shortWindowPersistence(history, c.id, key, resetAt, duration, used) : 1;
    total += share.share * rate * persistence;
  }
  return observed ? total : null;
}

/** Share-weighted short-window idle persistence for `key`, applied even when rate is anchored to a weekly window. */
function poolShortWindowPersistence(
  samples: HistorySample[], credentials: Credential[], key: string, shares: Map<string, AccountShare>, now: number, lookbackHours: number,
): number {
  let weighted = 0;
  let totalShare = 0;
  for (const c of credentials) {
    const share = shares.get(c.id);
    if (!share) continue;
    const window = c.windows.find((w) => w.key === key);
    const duration = window?.durationMs ?? 0;
    const resetAt = window?.resetsAt ? Date.parse(window.resetsAt) : NaN;
    const used = window?.usedPercent;
    if (!(duration > 0 && duration < DAY_MS && Number.isFinite(resetAt) && used != null && used > 0 && used < FULL)) {
      weighted += share.share;
      totalShare += share.share;
      continue;
    }
    const history = samples.filter((s) => Date.parse(s.at) >= now - lookbackHours * HOUR_MS
      && Date.parse(s.at) <= now && s.used[c.id]?.[key] !== undefined);
    weighted += share.share * shortWindowPersistence(history, c.id, key, resetAt, duration, used);
    totalShare += share.share;
  }
  return totalShare > 0 ? weighted / totalShare : 1;
}

/**
 * Converts a longer account-wide window's forecast rate into `key`'s pool units when both cover
 * the same accounts with measured cost ratios, so stacked charts share one exhaustion time.
 */
export function sustainedForecastRate(
  samples: HistorySample[], summaries: WindowSummary[], credentials: Credential[], key: string,
  shares: Map<string, AccountShare>, anchorKey: string | null, anchorShares: Map<string, AccountShare> | null,
  now: number, lookbackHours: number, profile: RhythmProfile = FLAT_RHYTHM, offset: TimezoneOffset = localOffset,
): number | null {
  const scoped = credentials.some((c) => c.windows.some((w) => w.key === key && w.scoped));
  if (!scoped && anchorKey && anchorKey !== key && anchorShares && anchorShares.size === shares.size && shares.size > 0) {
    let scale: number | null = null;
    let compatible = true;
    for (const [id, share] of shares) {
      const anchor = anchorShares.get(id);
      const shortCost = share.cost[anchorKey];
      const anchorCost = anchor?.cost[anchorKey];
      if (!anchor || !(shortCost && shortCost > 0) || !(anchorCost && anchorCost > 0)) {
        compatible = false;
        break;
      }
      scale = anchorCost / shortCost;
    }
    if (compatible && scale !== null) {
      const anchorRate = forecastRate(samples, summaries, credentials, anchorKey, anchorShares, now, lookbackHours, profile, offset);
      if (anchorRate !== null) {
        return anchorRate * scale * poolShortWindowPersistence(samples, credentials, key, shares, now, lookbackHours);
      }
    }
  }
  return forecastRate(samples, summaries, credentials, key, shares, now, lookbackHours, profile, offset);
}
