import { promptTokens } from '@shared/modelPrices';
import { RHYTHM_LOOKBACK_DAYS, type ActivityBucket } from '@shared/types';
export { RHYTHM_LOOKBACK_DAYS } from '@shared/types';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A week's hourly evidence avoids learning a schedule from a brief burst. */
export const RHYTHM_MIN_DAYS = 7;
/** Leave some demand in unfamiliar work hours. */
export const RHYTHM_FLAT_SHARE = 0.05;
export type RhythmProfile = readonly number[];
export const FLAT_RHYTHM: RhythmProfile = Object.freeze(Array<number>(24).fill(1));
/** Minutes west of UTC; injectable for deterministic local hours and DST tests. */
export type TimezoneOffset = (t: number) => number;
export const localOffset: TimezoneOffset = (t) => new Date(t).getTimezoneOffset();
const localTime = (t: number, offset: TimezoneOffset) => t - offset(t) * 60_000;
export const localHour = (t: number, offset: TimezoneOffset) => new Date(localTime(t, offset)).getUTCHours();
/** Epoch ms of the start of the local clock hour containing `t` (handles non-whole-hour UTC offsets). */
export const localHourStart = (t: number, offset: TimezoneOffset = localOffset) =>
  t - (((localTime(t, offset) % HOUR_MS) + HOUR_MS) % HOUR_MS);
export const nextLocalHour = (t: number, offset: TimezoneOffset) => localHourStart(t, offset) + HOUR_MS;

/** Learn hourly demand from cost when coverage is complete, otherwise use total tokens. */
export function rhythmProfile(buckets: ActivityBucket[], provider: string, now: number, offset: TimezoneOffset = localOffset): RhythmProfile {
  const today = Math.floor(localTime(now, offset) / DAY_MS);
  const evidence = buckets.filter((b) => !b.wholeDay && b.provider === provider && b.start <= now
    && Math.floor(localTime(b.start, offset) / DAY_MS) > today - RHYTHM_LOOKBACK_DAYS);
  const days = new Set<number>();
  const tokenHours = Array<number>(24).fill(0);
  const costHours = Array<number>(24).fill(0);
  let fullyPriced = true;
  for (const b of evidence) {
    const tokens = Math.max(0, promptTokens(b.provider, b) + b.outputTokens);
    if (tokens <= 0) continue;
    const cost = b.costUsd;
    const priced = Number.isFinite(cost) && cost >= 0 && b.unpricedRequests === 0;
    const local = localTime(b.start, offset);
    const hour = new Date(local).getUTCHours();
    days.add(Math.floor(local / DAY_MS));
    tokenHours[hour]! += tokens;
    if (priced) costHours[hour]! += cost;
    else fullyPriced = false;
  }
  const costTotal = costHours.reduce((sum, n) => sum + n, 0);
  const hours = fullyPriced && costTotal > 0 ? costHours : tokenHours;
  const total = hours === costHours ? costTotal : hours.reduce((sum, n) => sum + n, 0);
  if (days.size < RHYTHM_MIN_DAYS || total <= 0) return FLAT_RHYTHM;
  return hours.map((n) => RHYTHM_FLAT_SHARE + (1 - RHYTHM_FLAT_SHARE) * n * 24 / total);
}

/** Integrates piecewise-constant local-hour demand, preserving elapsed hours exactly for a flat profile. */
export function weightedHours(from: number, to: number, profile: RhythmProfile, offset: TimezoneOffset): number {
  if (profile.every((n) => n === 1)) return (to - from) / HOUR_MS;
  let hours = 0;
  for (let t = from; t < to;) {
    const next = Math.min(to, nextLocalHour(t, offset));
    hours += (next - t) / HOUR_MS * profile[localHour(t, offset)]!;
    t = next;
  }
  return hours;
}
