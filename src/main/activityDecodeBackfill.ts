import { decodeSample } from '@shared/decodeSpeed';
import type { ActivityCounts, ActivityEvent } from '@shared/types';
import type { Db } from './activityDb';
import { readTotalRows, storedTotalKey, type ActivityTotal } from './activityTotals';
import { countedUsage, identityEvent, identityKey, removalKey, type IdentityRow } from './usageLedger';
import { sameUsage as sameMatchedUsage } from './usageMerge';

/** Exact integer fields shared by totals and usage identities, used to prove which effort bucket owns a merged proxy row. */
const RESIDUAL_COUNTS = ['requests', 'failed', 'inputTokens', 'outputTokens', 'cachedTokens', 'cacheWriteTokens',
  'latencyCount', 'latencySumMs', 'ttftCount', 'ttftSumMs'] as const;
/** Padding around uncertain rows' timestamps to cover timezone and pinned-day offsets when loading peer identities. */
const RESIDUAL_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;
/** Caps residual checks per base-key group so adversarial hours never stall startup. */
const MAX_SOLVER_WORK = 100_000;
const UNSET = Symbol('unset');
const DISAGREE = Symbol('disagree');

type ResidualCounts = Pick<ActivityCounts, (typeof RESIDUAL_COUNTS)[number]>;
type Consensus = string | null | undefined | typeof UNSET | typeof DISAGREE;
type MatchedClientRow = IdentityRow & { client_rowid: number };

interface DecodeBackfillRow extends IdentityRow {
  identity_rowid: number;
  identity_effort: string | null;
  request_event: string;
}

interface CandidateBucket { key: string; effort: string | null }

interface PendingOwner {
  row: Omit<DecodeBackfillRow, 'request_event'>;
  counts: ActivityCounts;
  baseKey: string;
  options: CandidateBucket[];
  pruned: boolean;
}

interface OwnerType {
  items: PendingOwner[];
  counts: ActivityCounts;
  baseKey: string;
  options: CandidateBucket[];
  /** Number of items whose historical client match suggests options[1] (effort), for 2-option types. */
  hintAlt: number;
  /** Preferred option index for multi-option pruned types. */
  hintOption: number;
}

interface TypeAllocation { idx: number; counts: number[]; toSkip: number }

interface SearchFrame {
  pick: number;
  skipsLeft: number;
  branches: { counts: number[]; toSkip: number }[];
  /** Lazy cursor for 2-option types; unused when `branches` is populated. */
  maxBase: number;
  maxEffort: number;
  toSkip: number;
  maxSkip: number;
  order: number[];
  orderIdx: number;
  trailMark: number;
}

const addResidual = (res: ResidualCounts, c: ActivityCounts, factor: number) => {
  if (!factor) return;
  for (const k of RESIDUAL_COUNTS) res[k] += factor * c[k];
};

function maxCopies(res: ResidualCounts | undefined, c: ActivityCounts, limit: number): number {
  if (!res) return 0;
  let max = limit;
  for (const k of RESIDUAL_COUNTS) {
    if (res[k] < 0) return 0;
    if (c[k] > 0) max = Math.min(max, Math.floor(res[k] / c[k]));
  }
  return max;
}

function matchedClientPartner(clients: MatchedClientRow[], row: Omit<DecodeBackfillRow, 'request_event'>, proxyEvent: ActivityEvent): MatchedClientRow | null {
  const exact = row.upstream_id ? clients.filter((c) => c.upstream_id === row.upstream_id && c.provider === row.provider) : [];
  const matches = exact.length ? exact : clients.filter((c) => sameMatchedUsage(identityEvent(c), proxyEvent));
  return matches.length === 1 ? matches[0]! : null;
}

function allocationConsensus(type: OwnerType, counts: number[], toSkip: number): Consensus {
  const n = type.items.length;
  if (toSkip === n) return undefined;
  for (let i = 0; i < counts.length; i++) {
    if (counts[i] === n) return type.options[i]!.effort;
  }
  return DISAGREE;
}

/** Orders integer choices in `[lo, hi]` outward from `hint` so witness allocations are visited first. */
function hintOrder(lo: number, hi: number, hint: number): number[] {
  const out: number[] = [];
  const clamped = Math.max(lo, Math.min(hi, hint));
  out.push(clamped);
  for (let d = 1; clamped - d >= lo || clamped + d <= hi; d++) {
    if (clamped + d <= hi) out.push(clamped + d);
    if (clamped - d >= lo) out.push(clamped - d);
  }
  return out;
}

/** Solves one base-key group iteratively by interchangeable count types and persists only consensus owners. */
function solveGroup(
  items: PendingOwner[],
  residuals: Map<string, ResidualCounts>,
  hintEffortsFor: (item: PendingOwner) => readonly (string | null)[],
): Map<string, string | null | undefined> {
  const bucketKeys = [...new Set(items.flatMap((i) => i.options.map((o) => o.key)))].filter((k) => residuals.has(k));
  const sumRes = {} as ResidualCounts;
  const sumItems = {} as ResidualCounts;
  for (const f of RESIDUAL_COUNTS) {
    sumRes[f] = bucketKeys.reduce((n, k) => n + residuals.get(k)![f], 0);
    sumItems[f] = items.reduce((n, item) => n + item.counts[f], 0);
  }
  const exact = RESIDUAL_COUNTS.every((f) => sumRes[f] === sumItems[f]);
  const maxSkips = exact ? 0 : Math.max(0, items.length - sumRes.requests);
  const bySignature = new Map<string, OwnerType>();
  for (const item of items) {
    const keyPart = item.options.length === 2 ? item.options[1]!.key : item.row.key;
    const sig = JSON.stringify([keyPart, ...RESIDUAL_COUNTS.map((f) => item.counts[f])]);
    let group = bySignature.get(sig);
    if (!group) {
      group = { items: [], counts: item.counts, baseKey: item.baseKey, options: item.options, hintAlt: 0, hintOption: 0 };
      bySignature.set(sig, group);
    }
    group.items.push(item);
  }
  const types = [...bySignature.values()];
  const chosen = new Array<Consensus>(types.length).fill(UNSET);
  const used = new Array<boolean>(types.length).fill(false);
  const trail: TypeAllocation[] = [];
  const consensus = new Array<Consensus>(types.length).fill(UNSET);
  let solutions = 0;
  let allDisagreed = false;
  let exhausted = false;
  let work = 0;

  const apply = (idx: number, counts: number[], toSkip: number) => {
    const type = types[idx]!;
    for (let o = 0; o < counts.length; o++) {
      if (counts[o]) addResidual(residuals.get(type.options[o]!.key)!, type.counts, -counts[o]!);
    }
    used[idx] = true;
    chosen[idx] = allocationConsensus(type, counts, toSkip);
    trail.push({ idx, counts, toSkip });
  };
  const unwind = (mark: number) => {
    while (trail.length > mark) {
      const { idx, counts } = trail.pop()!;
      const type = types[idx]!;
      for (let o = 0; o < counts.length; o++) {
        if (counts[o]) addResidual(residuals.get(type.options[o]!.key)!, type.counts, counts[o]!);
      }
      used[idx] = false;
    }
  };
  const propagate = (skipsLeft: number): boolean => {
    if (skipsLeft > 0) return true;
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < types.length; i++) {
        if (used[i]) continue;
        if (++work > MAX_SOLVER_WORK) { exhausted = true; return false; }
        const type = types[i]!;
        const n = type.items.length;
        if (type.options.length === 2) {
          const maxBase = maxCopies(residuals.get(type.options[0]!.key), type.counts, n);
          const maxEffort = maxCopies(residuals.get(type.options[1]!.key), type.counts, n);
          const lo = Math.max(0, n - maxBase);
          const hi = Math.min(n, maxEffort);
          if (lo > hi) return false;
          if (lo === hi) { apply(i, [n - lo, lo], 0); changed = true; }
        } else {
          const fitting: number[] = [];
          for (let o = 0; o < type.options.length; o++) {
            if (maxCopies(residuals.get(type.options[o]!.key), type.counts, 1) >= 1) fitting.push(o);
          }
          if (!fitting.length) return false;
          if (fitting.length === 1) {
            const counts = new Array<number>(type.options.length).fill(0);
            counts[fitting[0]!] = 1;
            apply(i, counts, 0);
            changed = true;
          }
        }
      }
    }
    return true;
  };
  const recordSolution = () => {
    if (exact && !bucketKeys.every((k) => RESIDUAL_COUNTS.every((f) => residuals.get(k)![f] === 0))) return;
    solutions++;
    let anyAgreed = false;
    for (let i = 0; i < types.length; i++) {
      if (consensus[i] === UNSET) consensus[i] = chosen[i];
      else if (consensus[i] !== chosen[i]) consensus[i] = DISAGREE;
      if (consensus[i] !== DISAGREE) anyAgreed = true;
    }
    if (!anyAgreed) allDisagreed = true;
  };
  const setHints = (variant: number) => {
    for (let i = 0; i < types.length; i++) {
      if (used[i]) continue;
      const type = types[i]!;
      if (type.options.length === 2) {
        const target = type.options[1]!.effort;
        let alt = 0;
        for (const item of type.items) if (hintEffortsFor(item)[variant] === target) alt++;
        type.hintAlt = alt;
      } else {
        const hint = hintEffortsFor(type.items[0]!)[variant];
        const idx = type.options.findIndex((o) => o.effort === hint);
        type.hintOption = idx >= 0 ? idx : 0;
      }
    }
  };
  const verifyWitness = (depth0Mark: number, skipsLeft: number): boolean => {
    const before = solutions;
    let ok = true;
    for (let i = 0; i < types.length; i++) {
      if (used[i]) continue;
      const type = types[i]!;
      const n = type.items.length;
      if (type.options.length === 2) {
        const toEffort = type.hintAlt;
        const toBase = n - toEffort;
        if (maxCopies(residuals.get(type.options[0]!.key), type.counts, toBase) < toBase
          || maxCopies(residuals.get(type.options[1]!.key), type.counts, toEffort) < toEffort) { ok = false; break; }
        apply(i, [toBase, toEffort], 0);
      } else {
        const opt = type.hintOption;
        if (maxCopies(residuals.get(type.options[opt]!.key), type.counts, 1) < 1) { ok = false; break; }
        const counts = new Array<number>(type.options.length).fill(0);
        counts[opt] = 1;
        apply(i, counts, 0);
      }
    }
    if (ok && skipsLeft >= 0 && trail.length === types.length) recordSolution();
    unwind(depth0Mark);
    return solutions > before;
  };
  const makeFrame = (skipsLeft: number): SearchFrame | null => {
    let pick = -1;
    let bestChoices = Infinity;
    let bestBase = 0;
    let bestEffort = 0;
    let bestBranches: { counts: number[]; toSkip: number }[] = [];
    for (let i = 0; i < types.length; i++) {
      if (used[i]) continue;
      if (++work > MAX_SOLVER_WORK) { exhausted = true; return null; }
      const type = types[i]!;
      const n = type.items.length;
      if (type.options.length === 2) {
        const maxBase = maxCopies(residuals.get(type.options[0]!.key), type.counts, n);
        const maxEffort = maxCopies(residuals.get(type.options[1]!.key), type.counts, n);
        const maxSkip = Math.min(n, skipsLeft);
        let choices = 0;
        for (let s = 0; s <= maxSkip; s++) {
          const assignable = n - s;
          choices += Math.max(0, Math.min(assignable, maxEffort) - Math.max(0, assignable - maxBase) + 1);
        }
        if (choices < bestChoices) {
          pick = i; bestChoices = choices; bestBase = maxBase; bestEffort = maxEffort; bestBranches = [];
          if (choices === 0) break;
        }
      } else {
        const order = [type.hintOption, ...type.options.map((_, idx) => idx).filter((idx) => idx !== type.hintOption)];
        const branches: { counts: number[]; toSkip: number }[] = [];
        for (const o of order) {
          if (maxCopies(residuals.get(type.options[o]!.key), type.counts, 1) >= 1) {
            const counts = new Array<number>(type.options.length).fill(0);
            counts[o] = 1;
            branches.push({ counts, toSkip: 0 });
          }
        }
        if (skipsLeft > 0) branches.push({ counts: new Array<number>(type.options.length).fill(0), toSkip: 1 });
        if (branches.length < bestChoices) {
          pick = i; bestChoices = branches.length; bestBranches = branches;
          if (!branches.length) break;
        }
      }
    }
    if (pick < 0 || bestChoices === 0) return null;
    const type = types[pick]!;
    if (type.options.length > 2) {
      return { pick, skipsLeft, branches: bestBranches, maxBase: 0, maxEffort: 0, toSkip: 0, maxSkip: 0, order: [], orderIdx: 0, trailMark: trail.length };
    }
    const n = type.items.length;
    const lo = Math.max(0, n - bestBase);
    const hi = Math.min(n, bestEffort);
    return {
      pick, skipsLeft, branches: [], maxBase: bestBase, maxEffort: bestEffort, toSkip: 0, maxSkip: Math.min(n, skipsLeft),
      order: lo <= hi ? hintOrder(lo, hi, type.hintAlt) : [], orderIdx: 0, trailMark: trail.length,
    };
  };
  const nextBranch = (frame: SearchFrame): { counts: number[]; toSkip: number } | null => {
    const type = types[frame.pick]!;
    if (type.options.length > 2) return frame.orderIdx < frame.branches.length ? frame.branches[frame.orderIdx++]! : null;
    const n = type.items.length;
    while (frame.toSkip <= frame.maxSkip) {
      if (frame.orderIdx < frame.order.length) {
        const toEffort = frame.order[frame.orderIdx++]!;
        return { counts: [n - frame.toSkip - toEffort, toEffort], toSkip: frame.toSkip };
      }
      frame.toSkip++;
      if (frame.toSkip <= frame.maxSkip) {
        const assignable = n - frame.toSkip;
        const lo = Math.max(0, assignable - frame.maxBase);
        const hi = Math.min(assignable, frame.maxEffort);
        frame.order = lo <= hi ? hintOrder(lo, hi, type.hintAlt) : [];
        frame.orderIdx = 0;
      }
    }
    return null;
  };

  const depth0Forced = new Map<number, Consensus>();
  if (propagate(maxSkips)) {
    for (const entry of trail) depth0Forced.set(entry.idx, chosen[entry.idx]!);
    if (trail.length === types.length) {
      recordSolution();
    } else {
      setHints(0);
      if (!verifyWitness(trail.length, maxSkips)) {
        setHints(1);
        if (!verifyWitness(trail.length, maxSkips)) setHints(0);
      }
      const first = makeFrame(maxSkips);
      const frames: SearchFrame[] = first ? [first] : [];
      while (frames.length && !allDisagreed && !exhausted) {
        const frame = frames[frames.length - 1]!;
        unwind(frame.trailMark);
        const branch = nextBranch(frame);
        if (!branch) { frames.pop(); continue; }
        if (++work > MAX_SOLVER_WORK) { exhausted = true; break; }
        apply(frame.pick, branch.counts, branch.toSkip);
        const nextSkips = frame.skipsLeft - branch.toSkip;
        if (!propagate(nextSkips)) continue;
        if (trail.length === types.length) recordSolution();
        else {
          const next = makeFrame(nextSkips);
          if (next) frames.push(next);
        }
      }
    }
  }
  unwind(0);
  const out = new Map<string, string | null | undefined>();
  // When exact totals match all items, depth-0 forced splits hold in every feasible allocation even if branching hits the budget.
  if (solutions > 0 || (exhausted && exact)) {
    for (let i = 0; i < types.length; i++) {
      if (exhausted && !depth0Forced.has(i)) continue;
      const decided = solutions > 0 ? consensus[i] : depth0Forced.get(i)!;
      if (decided !== UNSET && decided !== DISAGREE) {
        for (const item of types[i]!.items) if (!item.pruned) out.set(item.row.key, decided);
      }
    }
  }
  return out;
}

/** Proves each uncertain merged proxy identity's owning effort bucket by subtracting known identities from recorded totals. */
function resolveUncertainOwners(
  db: Db,
  totals: Map<string, { key: string; total: ActivityTotal }>,
  uncertain: { row: DecodeBackfillRow; effort: string }[],
): Map<string, string | null | undefined> {
  const baseKeys = new Set<string>();
  const candidateKeys = new Set<string>();
  let minMs = Infinity;
  let maxMs = -Infinity;
  for (const { row, effort } of uncertain) {
    const baseKey = removalKey(row);
    baseKeys.add(baseKey);
    candidateKeys.add(baseKey);
    candidateKeys.add(removalKey(row, effort));
    const t = Date.parse(row.at);
    if (Number.isFinite(t)) { minMs = Math.min(minMs, t); maxMs = Math.max(maxMs, t); }
  }
  const siblingsByBase = new Map<string, CandidateBucket[]>();
  for (const [key, { total }] of totals) {
    if (!total.reasoningEffort) continue;
    const baseKey = storedTotalKey({ ...total, reasoningEffort: undefined });
    const list = siblingsByBase.get(baseKey) ?? [];
    list.push({ key, effort: total.reasoningEffort });
    siblingsByBase.set(baseKey, list);
  }
  const fromAt = Number.isFinite(minMs) ? new Date(minMs - RESIDUAL_WINDOW_MS).toISOString().slice(0, 10) : '';
  const toAt = Number.isFinite(maxMs) ? `${new Date(maxMs + RESIDUAL_WINDOW_MS).toISOString().slice(0, 10)}T99` : '\uffff';
  const rawPeers = db.prepare(`SELECT i.key, i.event, i.row_id, i.matched, i.source, i.at, i.provider, i.client, i.upstream_id,
    i.rowid AS identity_rowid, json_extract(i.event, '$.reasoningEffort') AS identity_effort, r.event AS request_event
    FROM usage_identities AS i LEFT JOIN requests AS r ON r.id = i.row_id
    WHERE i.source = 'proxy' AND i.at BETWEEN ? AND ?`).all(fromAt, toAt) as (Omit<DecodeBackfillRow, 'request_event'> & { request_event: string | null })[];
  const peers = rawPeers.map((peer) => {
    const baseKey = removalKey(peer);
    let ownedRequest = false;
    let reqEffort: string | null = null;
    if (peer.request_event) {
      const req = JSON.parse(peer.request_event) as ActivityEvent;
      req.source ??= 'proxy';
      if (identityKey(req) === peer.key) {
        ownedRequest = true;
        if (peer.matched === 1 && !peer.identity_effort && req.reasoningEffort) reqEffort = req.reasoningEffort;
      }
    }
    let options: CandidateBucket[] | null = null;
    let pruned = false;
    if (baseKeys.has(baseKey) && peer.matched === 1 && !peer.identity_effort) {
      if (reqEffort) {
        const effortKey = removalKey(peer, reqEffort);
        candidateKeys.add(effortKey);
        options = [{ key: baseKey, effort: null }, { key: effortKey, effort: reqEffort }];
      } else if (!ownedRequest) {
        const siblings = siblingsByBase.get(baseKey) ?? [];
        if (siblings.length) {
          for (const s of siblings) candidateKeys.add(s.key);
          options = [{ key: baseKey, effort: null }, ...siblings];
          pruned = true;
        }
      }
    }
    return { peer, baseKey, options, pruned };
  });
  const residuals = new Map<string, ResidualCounts>();
  for (const k of candidateKeys) {
    const entry = totals.get(k);
    if (!entry) continue;
    const copy = {} as ResidualCounts;
    for (const f of RESIDUAL_COUNTS) copy[f] = entry.total[f];
    residuals.set(k, copy);
  }
  const groups = new Map<string, PendingOwner[]>();
  for (const { peer, baseKey, options, pruned } of peers) {
    if (options) {
      const list = groups.get(baseKey) ?? [];
      list.push({ row: peer, counts: countedUsage(peer), baseKey, options, pruned });
      groups.set(baseKey, list);
    } else if (candidateKeys.has(baseKey)) {
      const res = residuals.get(baseKey);
      if (res) addResidual(res, countedUsage(peer), -1);
    }
  }
  const matchedClients = db.prepare(`SELECT rowid AS client_rowid, key, event, row_id, matched, source, at, provider, client, upstream_id
    FROM usage_identities WHERE row_id = ? AND source = 'client-log' AND matched = 1`);
  const hintCache = new Map<string, readonly (string | null)[]>();
  const hintEffortsFor = (item: PendingOwner): readonly (string | null)[] => {
    const cached = hintCache.get(item.row.key);
    if (cached) return cached;
    const partner = matchedClientPartner(matchedClients.all(item.row.row_id) as MatchedClientRow[], item.row, identityEvent(item.row));
    const clientFirst = !!partner && partner.client_rowid < item.row.identity_rowid;
    const ledger = clientFirst ? identityEvent(partner).reasoningEffort || null : null;
    const retained = clientFirst ? ledger ?? (item.options.length === 2 ? item.options[1]!.effort : null) : null;
    const hints = [ledger, retained] as const;
    hintCache.set(item.row.key, hints);
    return hints;
  };
  const resolved = new Map<string, string | null | undefined>();
  for (const items of groups.values()) {
    for (const [k, v] of solveGroup(items, residuals, hintEffortsFor)) resolved.set(k, v);
  }
  return resolved;
}

/** Backfills decode samples into their owning totals and identities. Caller owns the transaction. */
export function backfillRetainedDecodeTotals(db: Db): void {
  const retained = db.prepare(`SELECT i.key, i.event, i.row_id, i.matched, i.source, i.at, i.provider, i.client, i.upstream_id,
    i.rowid AS identity_rowid, json_extract(i.event, '$.reasoningEffort') AS identity_effort,
    r.event AS request_event FROM usage_identities AS i JOIN requests AS r ON r.id = i.row_id
    WHERE i.source = 'proxy' AND json_extract(i.event, '$.decodeCount') IS NULL
    AND r.failed = 0 AND json_type(r.event, '$.stream') = 'true'`).all() as DecodeBackfillRow[];
  if (!retained.length) return;
  const totals = new Map(readTotalRows(db).map((row) => [storedTotalKey(row.total), row]));
  const eligible: { row: DecodeBackfillRow; sample: { tokens: number; ms: number }; uncertainEffort: string | null }[] = [];
  const uncertain: { row: DecodeBackfillRow; effort: string }[] = [];
  for (const row of retained) {
    const request = JSON.parse(row.request_event) as ActivityEvent;
    request.source ??= 'proxy';
    if (identityKey(request) !== row.key) continue;
    const sample = decodeSample(request);
    if (!sample) continue;
    const uncertainEffort = row.matched === 1 && !row.identity_effort && request.reasoningEffort ? request.reasoningEffort : null;
    eligible.push({ row, sample, uncertainEffort });
    if (uncertainEffort) uncertain.push({ row, effort: uncertainEffort });
  }
  const resolved = uncertain.length ? resolveUncertainOwners(db, totals, uncertain) : null;
  const dirty = new Map<string, ActivityTotal>();
  const updateIdentity = db.prepare(`UPDATE usage_identities SET event = json_set(
    CASE WHEN @effort IS NULL THEN event ELSE json_set(event, '$.reasoningEffort', @effort) END,
    '$.decodeCount', 1, '$.decodeMs', @ms, '$.decodeTokens', @tokens) WHERE key = @key`);
  for (const { row, sample, uncertainEffort } of eligible) {
    let effort: string | null = null;
    if (uncertainEffort) {
      const decided = resolved!.get(row.key);
      if (decided === undefined) continue;
      effort = decided;
    }
    const entry = totals.get(removalKey(row, effort));
    if (!entry) continue;
    const { key: dbKey, total } = entry;
    total.decodeCount++;
    total.decodeMs += sample.ms;
    total.decodeTokens += sample.tokens;
    dirty.set(dbKey, total);
    updateIdentity.run({ ...sample, effort, key: row.key });
  }
  const updateTotal = db.prepare('UPDATE activity_totals SET total = ? WHERE key = ?');
  for (const [dbKey, total] of dirty) updateTotal.run(JSON.stringify(total), dbKey);
}
