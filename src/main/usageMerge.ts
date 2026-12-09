import type { ActivityEvent } from '@shared/types';

/** Client timestamps mark receipt; proxy timestamps can mark request start. Allows ordinary long responses on one machine. */
export const USAGE_MATCH_TOLERANCE_MS = 5 * 60_000;
const MS_PER_SECOND = 1000;
/** SQLite caps a seconds fraction below the next second (date.c parseHhMmSs). */
const SQLITE_MAX_FRACTION = 0.999;
const SECONDS_FRACTION = /:(\d{2})\.(\d+)/;

/** Milliseconds as SQLite's `unixepoch(at, 'subsec')` resolves a zoned ISO time: rounded half up (date.c computeJD), not truncated like Date.parse. */
export function sqliteTimeMs(at: string): number {
  const match = SECONDS_FRACTION.exec(at);
  if (!match) return Date.parse(at);
  const [text, secondsText, digits] = match as unknown as [string, string, string];
  const seconds = Number(secondsText);
  const wholeSecond = Date.parse(at.slice(0, match.index + 1) + secondsText + at.slice(match.index + text.length));
  let fraction = 0;
  let scale = 1;
  for (const digit of digits) { fraction = fraction * 10 + Number(digit); scale *= 10; }
  const capped = Math.min(fraction / scale, SQLITE_MAX_FRACTION);
  return wholeSecond - seconds * MS_PER_SECOND + Math.trunc((seconds + capped) * MS_PER_SECOND + 0.5);
}

/** The legacy matcher's time test (legacyUsage.ts SQL), for its JS replays. Session pairs keep sameUsage's Date.parse, which matched them. */
export const withinLegacyMatchWindow = (a: string, b: string): boolean => Math.abs(sqliteTimeMs(a) - sqliteTimeMs(b)) <= USAGE_MATCH_TOLERANCE_MS;

export type UsageIdentity = Pick<ActivityEvent, 'upstreamId' | 'sessionId' | 'provider' | 'inputTokens' | 'outputTokens' | 'cachedTokens' | 'cacheWriteTokens' | 'at'>;
export const normalizedSession = (s: string | null): string | null => s?.replace(/:agent:.*$/, '') ?? null;

export const fallbackKey = (e: UsageIdentity): string => JSON.stringify([
  normalizedSession(e.sessionId), e.provider, e.inputTokens, e.outputTokens, e.cachedTokens, e.cacheWriteTokens,
]);

/** fallback_key bounds [lo, hi) holding every identity whose normalized session is `session`'s; JSON ends the session with `",`. */
export function fallbackSessionRange(session: string): [string, string] {
  const lo = `${JSON.stringify([normalizedSession(session)]).slice(0, -1)},`;
  return [lo, `${lo.slice(0, -1)}-`];
}

/** Distinct known response IDs never fall back to a heuristic. Unknown sessions never match heuristically. */
export function sameUsage(a: UsageIdentity, b: UsageIdentity): boolean {
  if (a.provider !== b.provider) return false;
  if (a.upstreamId && b.upstreamId) return a.upstreamId === b.upstreamId;
  return !!a.sessionId && normalizedSession(a.sessionId) === normalizedSession(b.sessionId)
    && a.inputTokens === b.inputTokens && a.outputTokens === b.outputTokens
    && a.cachedTokens === b.cachedTokens && a.cacheWriteTokens === b.cacheWriteTokens
    && Math.abs(Date.parse(a.at) - Date.parse(b.at)) <= USAGE_MATCH_TOLERANCE_MS;
}

/** One-to-one matching preserves separate requests with identical usage. Proxy order and rows are preserved. */
export function mergeUsage(proxy: ActivityEvent[], imported: ActivityEvent[]): ActivityEvent[] {
  const used = new Set<number>();
  const seen = new Set<string>();
  return [...proxy, ...imported.filter((e) => {
    if (seen.has(e.requestId)) return false;
    seen.add(e.requestId);
    const exact = e.upstreamId ? proxy.findIndex((p, n) => !used.has(n) && p.upstreamId === e.upstreamId && sameUsage(p, e)) : -1;
    const i = exact >= 0 ? exact : proxy.findIndex((p, n) => !used.has(n) && sameUsage(p, e));
    if (i < 0) return true;
    used.add(i);
    return false;
  })];
}
