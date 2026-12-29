import { closeSync, existsSync, openSync, readFileSync, writeSync } from 'node:fs';
import type { Credential, ResetCreditOutcome, UsageSnapshot } from '@shared/types';
import { activityStorage, appPaths } from './paths';

/** Held reset credits as the proxy reported them; Claude adds one entry per grant. */
export interface LoggedBalance {
  available: number;
  applicable: number;
  expiries: string[];
  grants?: { id: string; label: string; available: number; applicable: number; expiresAt: string | null; clears?: string[] }[];
}

/** One line of `reset-credits.jsonl`: a changed balance, or one attempt to spend a credit. */
export type ResetCreditEntry =
  | { at: string; kind: 'balance'; credentialId: string; provider: string; checkedAt: string; balance: LoggedBalance }
  | { at: string; kind: 'use'; credentialId: string; provider: string; grantId: string | null; outcome: ResetCreditOutcome | null; error: string | null };

export function balanceOf(c: Credential): LoggedBalance | null {
  const r = c.resetCredits;
  if (!r) return null;
  return {
    available: r.available, applicable: r.applicable, expiries: r.expiries,
    ...(r.grants ? {
      grants: r.grants.map((g) => ({
        id: g.id, label: g.label, available: g.available, applicable: g.applicable, expiresAt: g.expiresAt,
        ...(g.clears.length ? { clears: g.clears } : {}),
      })),
    } : {}),
  };
}

/** Held counts only; `applicable` follows limits being hit and cleared, not the balance. */
const heldKey = (b: LoggedBalance): string =>
  JSON.stringify([b.available, (b.grants ?? []).map((g) => `${g.id}=${g.available}`).sort()]);

/** Balance entries for credentials whose held credits differ from `last`, which is updated in place. */
export function balanceChanges(snapshot: UsageSnapshot, last: Map<string, string>): ResetCreditEntry[] {
  const out: ResetCreditEntry[] = [];
  for (const c of snapshot.credentials) {
    const balance = balanceOf(c);
    if (!balance) continue;
    const key = heldKey(balance);
    if (last.get(c.id) === key) continue;
    last.set(c.id, key);
    out.push({ at: snapshot.fetchedAt, kind: 'balance', credentialId: c.id, provider: c.provider, checkedAt: c.resetCredits!.checkedAt, balance });
  }
  return out;
}

/** One log line, or null for a blank or partly written one. */
function parseLine(line: string): ResetCreditEntry | null {
  if (!line.trim()) return null;
  try {
    return JSON.parse(line) as ResetCreditEntry;
  } catch {
    return null;
  }
}

/** Written bytes are already in the file, so a failed close loses nothing; it must not stop a poll. */
function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch (err) {
    console.error('[reset-credits] could not close log:', err);
  }
}

/** Log file text for `entries`, one JSON line each. */
export const serializeEntries = (entries: readonly ResetCreditEntry[]): string => entries.map((e) => `${JSON.stringify(e)}\n`).join('');

/** Every whole entry in the log file, in file order. */
export function readResetCreditLog(): ResetCreditEntry[] {
  if (!existsSync(appPaths.resetCreditLogFile)) return [];
  return readFileSync(appPaths.resetCreditLogFile, 'utf8').split('\n').map(parseLine).filter((e) => e !== null);
}

/** Both logs' entries once each, oldest first, so replay ends on each account's newest balance. */
export function mergeResetCreditLogs(local: readonly ResetCreditEntry[], incoming: readonly ResetCreditEntry[]): ResetCreditEntry[] {
  const byLine = new Map<string, ResetCreditEntry>();
  for (const entry of [...local, ...incoming]) byLine.set(JSON.stringify(entry), entry);
  return [...byLine.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** Window around a reset-credit balance drop or spend within which an account's quota drop is attributed to that credit. */
export const RESET_CREDIT_SPEND_WINDOW_MS = 15 * 60_000;
/** Maximum interval between two balance checks treated as a single external spend window. */
const MAX_EXTERNAL_SPEND_GAP_MS = 24 * 60 * 60_000;

export interface ResetCreditSpend {
  from: number;
  to: number;
  /** Window keys cleared by the spent grant(s); null when unknown (applies to any window on the credential). */
  clears: string[] | null;
}

function expiredBetween(expiries: readonly string[], from: number, to: number): number {
  let count = 0;
  for (const iso of expiries) {
    const exp = Date.parse(iso);
    if (Number.isFinite(exp) && exp > from && exp <= to) count++;
  }
  return count;
}

/** Extracts spend intervals for `credentialId` (via Spillway `use` or non-expired external balance drops), scoped by grant `clears` when known. */
export function resetCreditSpends(entries: readonly ResetCreditEntry[], credentialId: string): ResetCreditSpend[] {
  const spends: ResetCreditSpend[] = [];
  let prevBalance: LoggedBalance | null = null;
  let prevCheckedAt: number | null = null;
  const grantClears = new Map<string, string[]>();

  for (const entry of entries) {
    if (entry.credentialId !== credentialId) continue;
    const at = Date.parse(entry.at);
    if (!Number.isFinite(at)) continue;
    if (entry.kind === 'use') {
      if (entry.outcome === 'reset') {
        const clears = entry.grantId ? grantClears.get(entry.grantId) ?? null : null;
        spends.push({ from: at - RESET_CREDIT_SPEND_WINDOW_MS, to: at + RESET_CREDIT_SPEND_WINDOW_MS, clears: clears?.length ? clears : null });
      }
      continue;
    }
    for (const g of entry.balance.grants ?? []) {
      if (g.clears?.length) grantClears.set(g.id, g.clears);
    }
    const checked = Date.parse(entry.checkedAt);
    const checkedAt = Number.isFinite(checked) ? checked : at;
    if (prevBalance !== null && prevCheckedAt !== null && entry.balance.available < prevBalance.available) {
      const drop = prevBalance.available - entry.balance.available;
      const gapFrom = checkedAt - prevCheckedAt <= MAX_EXTERNAL_SPEND_GAP_MS
        ? prevCheckedAt - RESET_CREDIT_SPEND_WINDOW_MS
        : checkedAt - RESET_CREDIT_SPEND_WINDOW_MS;
      const nextGrants = entry.balance.grants ?? (entry.balance.available === 0 ? [] : undefined);
      if (prevBalance.grants?.length && nextGrants !== undefined) {
        const nextById = new Map(nextGrants.map((g) => [g.id, g.available]));
        let expiredGrantCredits = 0;
        const spentGrants: NonNullable<LoggedBalance['grants']> = [];
        for (const g of prevBalance.grants) {
          const grantDrop = Math.max(0, g.available - (nextById.get(g.id) ?? 0));
          if (grantDrop === 0) continue;
          const exp = g.expiresAt ? Date.parse(g.expiresAt) : NaN;
          if (Number.isFinite(exp) && exp > prevCheckedAt && exp <= checkedAt) {
            expiredGrantCredits += grantDrop;
          } else {
            spentGrants.push(g);
          }
        }
        const expired = Math.max(expiredGrantCredits, expiredBetween(prevBalance.expiries, prevCheckedAt, checkedAt));
        if (drop > expired && spentGrants.length > 0) {
          const clears = spentGrants.every((g) => g.clears?.length)
            ? [...new Set(spentGrants.flatMap((g) => g.clears!))]
            : null;
          spends.push({ from: gapFrom, to: checkedAt + RESET_CREDIT_SPEND_WINDOW_MS, clears });
        }
      } else {
        const expired = expiredBetween(prevBalance.expiries, prevCheckedAt, checkedAt);
        if (drop > expired) {
          spends.push({ from: gapFrom, to: checkedAt + RESET_CREDIT_SPEND_WINDOW_MS, clears: null });
        }
      }
    }
    prevBalance = entry.balance;
    prevCheckedAt = checkedAt;
  }
  return spends;
}

/** True when a manual reset credit spend occurred near `detectedAt` for `credentialId` (and matching `windowKey` when grant scope is known). */
export function wasResetCreditSpend(entries: readonly ResetCreditEntry[], credentialId: string, detectedAt: number, windowKey?: string): boolean {
  return resetCreditSpends(entries, credentialId).some((spend) =>
    detectedAt >= spend.from && detectedAt <= spend.to
    && (spend.clears === null || windowKey === undefined || spend.clears.includes(windowKey)),
  );
}

/** Append-only log of reset-credit balances and spends, beside the usage history. Never pruned: it grows only on changes. */
class ResetCreditLog {
  private lastHeld: Map<string, string> | null = null;
  private cachedEntries: ResetCreditEntry[] | null = null;
  /** Bytes a failed or short write left behind (storage folder offline, disk full), written first on the next append. */
  private unwritten = Buffer.alloc(0);
  /** The file ended mid-line at startup (a write cut short by exit); the next write starts a new line. */
  private lineOpen = false;

  private held(): Map<string, string> {
    if (this.lastHeld) return this.lastHeld;
    this.lastHeld = new Map();
    try {
      if (!existsSync(appPaths.resetCreditLogFile)) return this.lastHeld;
      const text = readFileSync(appPaths.resetCreditLogFile, 'utf8');
      this.lineOpen = text.length > 0 && !text.endsWith('\n');
      for (const line of text.split('\n')) {
        const entry = parseLine(line);
        if (entry?.kind === 'balance') this.lastHeld.set(entry.credentialId, heldKey(entry.balance));
      }
    } catch (err) {
      console.error('[reset-credits] unreadable log, logging every balance again:', err);
    }
    return this.lastHeld;
  }

  private append(entries: ResetCreditEntry[]): void {
    this.held();
    if (this.cachedEntries && entries.length) this.cachedEntries.push(...entries);
    if (this.lineOpen) {
      this.unwritten = Buffer.concat([this.unwritten, Buffer.from('\n')]);
      this.lineOpen = false;
    }
    this.unwritten = Buffer.concat([this.unwritten, Buffer.from(serializeEntries(entries))]);
    if (!this.unwritten.length) return;
    let fd: number | null = null;
    try {
      activityStorage().verifyActive();
      fd = openSync(appPaths.resetCreditLogFile, 'a');
      // A short write reports its count; keeping only the rest means a retry never repeats or splits an entry.
      while (this.unwritten.length) this.unwritten = this.unwritten.subarray(writeSync(fd, this.unwritten));
    } catch (err) {
      console.error(`[reset-credits] could not write log, keeping ${this.unwritten.length} bytes for the next try:`, err);
    } finally {
      if (fd !== null) closeQuietly(fd);
    }
  }

  /** Logs each credential whose held credits changed since the last logged balance. */
  observe(snapshot: UsageSnapshot): void {
    this.append(balanceChanges(snapshot, this.held()));
  }

  /** Logs one spend attempt with the provider's outcome, or the error when there is none. */
  use(credential: Pick<Credential, 'id' | 'provider'>, grantId: string | undefined, outcome: ResetCreditOutcome | null, error: string | null): void {
    this.append([{ at: new Date().toISOString(), kind: 'use', credentialId: credential.id, provider: credential.provider, grantId: grantId ?? null, outcome, error }]);
  }

  /** True when `credentialId` spent a reset credit near `detectedAt`, excluding manual spends from provider early-reset alerts. */
  wasManualSpend(credentialId: string, detectedAt: number, windowKey?: string): boolean {
    this.cachedEntries ??= readResetCreditLog();
    return wasResetCreditSpend(this.cachedEntries, credentialId, detectedAt, windowKey);
  }
}

export const resetCreditLog = new ResetCreditLog();
