import { addResidual, makeFrame, maxCopies, nextBranch, RESIDUAL_COUNTS, type OwnerType, type PendingOwner, type ResidualCounts, type SearchFrame } from './activityDecodeAllocations';

/** Caps residual checks per base-key group so adversarial hours never stall startup. */
const MAX_SOLVER_WORK = 100_000;
const UNSET = Symbol('unset');
const DISAGREE = Symbol('disagree');
type Consensus = string | null | undefined | typeof UNSET | typeof DISAGREE;
interface TypeAllocation { idx: number; counts: number[]; toSkip: number }

function allocationConsensus(type: OwnerType, counts: number[], toSkip: number): Consensus {
  const n = type.items.length;
  if (toSkip === n) return undefined;
  for (let i = 0; i < counts.length; i++) {
    if (counts[i] === n) return type.options[i]!.effort;
  }
  return DISAGREE;
}

/** Solves one base-key group iteratively by interchangeable count types and persists only consensus owners. */
export function solveGroup(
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
  const checkWork = () => {
    if (++work <= MAX_SOLVER_WORK) return true;
    exhausted = true;
    return false;
  };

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
        if (!checkWork()) return false;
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
      const first = makeFrame(types, used, residuals, maxSkips, trail.length, checkWork);
      const frames: SearchFrame[] = first ? [first] : [];
      while (frames.length && !allDisagreed && !exhausted) {
        const frame = frames[frames.length - 1]!;
        unwind(frame.trailMark);
        const branch = nextBranch(frame, types[frame.pick]!);
        if (!branch) { frames.pop(); continue; }
        if (!checkWork()) break;
        apply(frame.pick, branch.counts, branch.toSkip);
        const nextSkips = frame.skipsLeft - branch.toSkip;
        if (!propagate(nextSkips)) continue;
        if (trail.length === types.length) recordSolution();
        else {
          const next = makeFrame(types, used, residuals, nextSkips, trail.length, checkWork);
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
