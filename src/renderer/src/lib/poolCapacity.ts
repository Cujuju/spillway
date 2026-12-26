import type { QuotaWindowSummary } from '@shared/quotaValue';
import type { Credential, HistorySample, LimitWindow } from '@shared/types';
import { consumedBetween } from '@shared/usageWindows';

/**
 * Account window sizes, in Pro 5-hour sessions, so plans add up. Session size is the plan multiplier,
 * else measured (sizesFromEvidence). Longer windows use each account's measured session-to-window ratio.
 */

/** Plan size when the proxy reports none (other providers, older proxies, Team): Pro-sized. */
const UNKNOWN_PLAN_MULTIPLIER = 1;
/** Both windows must have moved this many percent before a ratio counts; whole-percent readings keep its error near 20% or less. */
const MIN_MEASURED_PERCENT = 5;
/** Antigravity summary windows pair as `<group>-5h` and `<group>-weekly`; each group is its own quota. */
const ANTIGRAVITY_GROUP = /^(ag_summary:.+)-(?:5h|weekly)$/;

export interface AccountShare {
  /** Fraction of the pool's capacity for the pooled window; shares sum to 1. */
  share: number;
  /** Account percent of each window used per 1% of the pool. */
  cost: Record<string, number>;
}

export interface PoolEvidence {
  /** API dollars one full session window holds, from SessionValues; null when Plans has no estimate. */
  measuredSessionUsd(c: Credential, session: string): number | null;
  /** Cached per-account consumed percent for a window key across the evidence samples. */
  consumed(id: string, key: string): number;
}

/** Windows that can bound `key`: its Antigravity group's pair, else every window. */
export function boundingWindows(c: Credential, key: string): LimitWindow[] {
  const group = ANTIGRAVITY_GROUP.exec(key)?.[1];
  return group === undefined ? c.windows : c.windows.filter((w) => w.key === `${group}-5h` || w.key === `${group}-weekly`);
}

/** The session window for `key`: its Antigravity group's 5-hour window, else the shortest account-wide window with a known length. */
function sessionWindow(c: Credential, key: string): LimitWindow | null {
  const grouped = ANTIGRAVITY_GROUP.test(key) ? boundingWindows(c, key).find((w) => w.key.endsWith('-5h') && w.durationMs !== null) : undefined;
  if (grouped) return grouped;
  let best: LimitWindow | null = null;
  for (const w of c.windows) {
    if (w.scoped || w.durationMs === null) continue;
    if (!best || w.durationMs < best.durationMs!) best = w;
  }
  return best;
}

/** Session percent per 1% of `key` on one account, or null when history is too thin. */
function measuredRatio(evidence: PoolEvidence, id: string, session: string, key: string): number | null {
  const s = evidence.consumed(id, session);
  const k = evidence.consumed(id, key);
  return s >= MIN_MEASURED_PERCENT && k >= MIN_MEASURED_PERCENT ? s / k : null;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

type TimedSample = { sample: HistorySample; time: number };

function windowUsage(samples: TimedSample[], id: string, key: string): number {
  let percent = 0;
  let prev: TimedSample | undefined;
  for (const next of samples) {
    const { sample, time } = next;
    const used = sample.used[id]?.[key];
    if (used === undefined) continue;
    if (prev) {
      const reset = prev.sample.resets?.[id]?.[key];
      // The missing-next-reset case uses the parsed timestamp instead of parsing again.
      if (reset !== undefined && sample.resets?.[id]?.[key] === undefined) {
        percent += reset <= time ? used : Math.max(0, used - prev.sample.used[id]![key]!);
      } else {
        percent += consumedBetween(prev.sample, sample, id, key) ?? 0;
      }
    }
    prev = next;
  }
  return percent;
}

/** API dollars per full window, by credential and window key: the estimates Activity → Plans shows. */
export type SessionValues = ReadonlyMap<string, number>;

const valueKey = (credentialId: string, windowKey: string) => `${credentialId}\0${windowKey}`;

export const NO_SESSION_VALUES: SessionValues = new Map();

/** Session values from `estimateQuotaWindows` (src/main/quotaValue.ts), so pool sizing and Plans agree. */
export function sessionValues(summaries: readonly QuotaWindowSummary[]): SessionValues {
  return new Map(summaries.map((s) => [valueKey(s.credentialId, s.windowKey), s.estimate.usdPerFull]));
}

export function preparePoolEvidence(samples: HistorySample[], values: SessionValues): PoolEvidence {
  const sorted = samples.map((sample) => ({ sample, time: Date.parse(sample.at) }));
  if (sorted.some(({ time }, i) => i > 0 && time < sorted[i - 1]!.time)) sorted.sort((a, b) => a.time - b.time);
  const windows = new Map<string, number>();
  return {
    measuredSessionUsd: (c, session) => values.get(valueKey(c.id, session)) ?? null,
    consumed(id, key) {
      const cacheKey = valueKey(id, key);
      const cached = windows.get(cacheKey);
      if (cached !== undefined) return cached;
      const percent = windowUsage(sorted, id, key);
      windows.set(cacheKey, percent);
      return percent;
    },
  };
}

/**
 * Session window size per account, in Pro sessions: the plan multiple, else measured dollars over
 * the known-plan accounts' dollars per Pro session. Otherwise Pro-sized.
 */
function sizesFromEvidence(accounts: Credential[], evidence: PoolEvidence, sessionOf: (c: Credential) => LimitWindow | null): Map<string, number> {
  const usd = new Map(accounts.map((c) => {
    const session = sessionOf(c);
    return [c.id, session ? evidence.measuredSessionUsd(c, session.key) : null] as const;
  }));
  const multiplier = (c: Credential) => c.plan?.multiplier ?? null;
  const usdPerPro = mean(accounts.flatMap((c) => (multiplier(c) && usd.get(c.id) ? [usd.get(c.id)! / multiplier(c)!] : [])));
  const anyKnown = accounts.some((c) => multiplier(c) !== null);
  const meanUsd = mean(accounts.flatMap((c) => usd.get(c.id) ?? []));
  return new Map(accounts.map((c) => {
    const measured = usd.get(c.id) ?? null;
    if (multiplier(c) !== null) return [c.id, multiplier(c)!];
    if (measured !== null && usdPerPro !== null) return [c.id, measured / usdPerPro];
    // No known plan in the pool: compare measured dollars directly; unmeasured accounts get the mean.
    if (!anyKnown && meanUsd !== null) return [c.id, measured ?? meanUsd];
    return [c.id, UNKNOWN_PLAN_MULTIPLIER];
  }));
}

/**
 * Per-account share of the pool for `key` and the cost of 1 pool-percent in each window.
 * Uses all of `samples` and `values`: plans change rarely.
 */
export function poolShares(samples: HistorySample[], credentials: Credential[], key: string | ((c: Credential) => string | undefined), values: SessionValues, evidence = preparePoolEvidence(samples, values)): Map<string, AccountShare> {
  const keyFor = typeof key === 'string' ? () => key : key;
  const keys = new Map<string, string>();
  const accounts = credentials.filter((c) => {
    if (c.disabled) return false;
    const selected = keyFor(c);
    if (selected === undefined || !c.windows.some((w) => w.key === selected && w.usedPercent !== null)) return false;
    keys.set(c.id, selected);
    return true;
  });
  const sessionOf = (c: Credential) => sessionWindow(c, keys.get(c.id)!);
  const measured = new Map<string, Map<string, number>>();
  for (const c of accounts) {
    const session = sessionOf(c);
    const ratios = new Map<string, number>();
    for (const w of boundingWindows(c, keys.get(c.id)!)) {
      const r = session && w.key !== session.key ? measuredRatio(evidence, c.id, session.key, w.key) : null;
      if (r !== null) ratios.set(w.key, r);
    }
    measured.set(c.id, ratios);
  }
  // Own history, else the mean of same-tier accounts, else of all measured accounts.
  const ratioFor = (c: Credential, windowKey: string): number | null => {
    if (windowKey === sessionOf(c)?.key) return 1;
    const own = measured.get(c.id)!.get(windowKey);
    if (own !== undefined) return own;
    const of = (cs: Credential[]) => mean(cs.flatMap((x) => measured.get(x.id)!.get(windowKey) ?? []));
    return of(accounts.filter((x) => c.plan && x.plan?.tier === c.plan.tier)) ?? of(accounts);
  };
  // For a scoped `key`, other traffic also moves the session window, so its size runs high.
  const session = sizesFromEvidence(accounts, evidence, sessionOf);
  // Unknown ratios keep plan weighting; remaining quota cannot be converted, but exhaustion still blocks use.
  const sizes = new Map(accounts.map((c) => {
    const multiplier = session.get(c.id)!;
    return [c.id, new Map(boundingWindows(c, keys.get(c.id)!).map((w) => {
      const ratio = ratioFor(c, w.key);
      return [w.key, { size: multiplier * (ratio ?? 1), known: ratio !== null }] as const;
    }))] as const;
  }));
  const total = accounts.reduce((sum, c) => sum + sizes.get(c.id)!.get(keys.get(c.id)!)!.size, 0);
  return new Map(accounts.map((c) => {
    const size = sizes.get(c.id)!;
    // Two windows cap each other only when both sizes are measured against the session window.
    const target = keys.get(c.id)!;
    const keyKnown = size.get(target)!.known;
    const cost = [...size].filter(([k, x]) => k === target || (keyKnown && x.known)).map(([k, x]) => [k, total / x.size] as const);
    return [c.id, { share: size.get(target)!.size / total, cost: Object.fromEntries(cost) }];
  }));
}
