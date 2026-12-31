import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import {
  EARLY_RESET_HISTORY_RETENTION_MS,
  earlyResetWindowLabel,
  isEarlyResetDismissed,
  isValidEarlyResetDismissal,
  isValidRecordedEarlyReset,
  MAX_DISMISSED_EARLY_RESETS,
  MAX_RECORDED_EARLY_RESETS,
  mergeEarlyResetDismissals,
  mergeRecordedEarlyResets,
  sameEarlyReset,
  type ActiveEarlyReset,
  type EarlyResetDismissal,
  type EarlyResetDismissalInput,
  type RecordedEarlyReset,
} from '@shared/earlyResets';
import { maskEmails } from '@shared/privacy';
import type { Credential, HistorySample, UsageSnapshot } from '@shared/types';
import { earlyResetFor, earlyResetFromWatermark, isDefiniteInPlaceReset, isExtraSpendWindow, isReboundedDipInHistory, sameReset, windowObservationMs } from '@shared/usageWindows';
import { appPaths } from './paths';
import { ambiguousPlanAccountKeys, credentialIdHash } from './planAccounts';
import { resetCreditLog } from './resetCreditLog';
import { writeFileAtomic } from './settingsStore';

/** Sibling accounts on the same provider corroborated within this window relax the 1%→0% noise floor. */
const SIBLING_CORROBORATION_WINDOW_MS = 15 * 60_000;
/** Provisional hold window before persisting/syncing a moderate non-zero mid-window dip (e.g. 81%→70%). */
const PROVISIONAL_DIP_HOLD_MS = 30 * 60_000;
/** Post-reset usage below this is clearly near-zero and never held as a provisional mid-window dip. */
const NEAR_ZERO_USED_PERCENT = 1;

function isProvisionalDip(r: Pick<RecordedEarlyReset, 'inPlace' | 'detectedAt' | 'previousUsedPercent' | 'newUsedPercent'>, now: number): boolean {
  if (!r.inPlace) return false;
  if (r.newUsedPercent === undefined || r.newUsedPercent < NEAR_ZERO_USED_PERCENT) return false;
  if (isDefiniteInPlaceReset(r.previousUsedPercent, r.newUsedPercent)) return false;
  return now - r.detectedAt < PROVISIONAL_DIP_HOLD_MS;
}

/** Cross-machine stable, privacy-safe account key matching `planAccounts.ts`. */
export function accountKeyForCredential(c: Pick<Credential, 'id' | 'provider' | 'email' | 'accountKey'>): string {
  if (c.accountKey) return c.accountKey;
  const login = c.email?.trim().toLowerCase();
  if (login) return createHash('sha256').update(JSON.stringify([c.provider, login])).digest('hex');
  return credentialIdHash(c.id);
}

/** Duplicate active logins can represent different organizations with independent limits. */
function keyedCredentials(credentials: readonly Credential[]): Credential[] {
  if (credentials.every((c) => c.accountKey)) return [...credentials];
  const ambiguous = new Set(Object.values(ambiguousPlanAccountKeys(credentials)).flat());
  return credentials.map((c) => ({
    ...c, accountKey: ambiguous.has(c.id) ? credentialIdHash(c.id) : accountKeyForCredential(c),
  }));
}

/** Stamps cross-machine `accountKey` onto every credential without exposing raw emails. */
export function stampAccountKeys(snapshot: UsageSnapshot): UsageSnapshot {
  return {
    ...snapshot,
    credentials: keyedCredentials(snapshot.credentials),
  };
}

function readDismissals(file: string): EarlyResetDismissal[] {
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter(isValidEarlyResetDismissal).slice(-MAX_DISMISSED_EARLY_RESETS);
  } catch (err) {
    console.error(`[early-resets] unreadable ${file}, starting empty:`, err);
    return [];
  }
}

function readRecords(file: string | null): RecordedEarlyReset[] {
  if (!file || !existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter(isValidRecordedEarlyReset).slice(-MAX_RECORDED_EARLY_RESETS);
  } catch (err) {
    console.error(`[early-resets] unreadable ${file}, starting empty:`, err);
    return [];
  }
}

export type EarlyResetPropagator = (added: EarlyResetDismissal[]) => void;
export type EarlyResetRecordPropagator = (added: RecordedEarlyReset[]) => void;

function toRecord(r: ActiveEarlyReset): RecordedEarlyReset {
  return {
    provider: r.provider,
    accountKey: r.accountKey,
    ...(r.accountLabel ? { accountLabel: r.accountLabel } : {}),
    windowKey: r.windowKey,
    label: r.label,
    detectedAt: r.detectedAt,
    previousResetAt: r.previousResetAt,
    newResetAt: r.newResetAt,
    aheadByMs: r.aheadByMs,
    ...(r.previousUsedPercent !== undefined ? { previousUsedPercent: r.previousUsedPercent } : {}),
    ...(r.newUsedPercent !== undefined ? { newUsedPercent: r.newUsedPercent } : {}),
    ...(r.inPlace ? { inPlace: true } : {}),
  };
}

export function createEarlyResetStore(
  filePath: () => string,
  wasManualCreditSpend: (credentialId: string, detectedAt: number, windowKey?: string) => boolean = (id, at, key) => resetCreditLog.wasManualSpend(id, at, key),
  historyFilePath: () => string | null = () => null,
) {
  const events = new EventEmitter();
  let cache: EarlyResetDismissal[] | null = null;
  let recordsCache: RecordedEarlyReset[] | null = null;
  let propagator: EarlyResetPropagator | null = null;
  let recordPropagator: EarlyResetRecordPropagator | null = null;

  function load(): EarlyResetDismissal[] {
    cache ??= readDismissals(filePath());
    return cache;
  }

  function saveRecords(merged: RecordedEarlyReset[]): void {
    const file = historyFilePath();
    if (!file) return;
    try {
      writeFileAtomic(file, JSON.stringify(merged, null, 2));
    } catch (err) {
      console.error('[early-resets] could not save history:', err);
    }
  }

  function loadRecords(now = Date.now()): RecordedEarlyReset[] {
    recordsCache ??= readRecords(historyFilePath());
    const cutoff = now - EARLY_RESET_HISTORY_RETENTION_MS;
    const pruned = recordsCache.filter((r) => r.detectedAt >= cutoff);
    if (pruned.length !== recordsCache.length) {
      recordsCache = pruned;
      saveRecords(pruned);
    }
    return recordsCache;
  }

  function resolveInput(
    input: EarlyResetDismissalInput,
    credentials: readonly Credential[],
    now: number,
  ): EarlyResetDismissal | null {
    if (!input || typeof input !== 'object') return null;
    const provider = typeof input.provider === 'string' ? input.provider.trim() : '';
    const windowKey = typeof input.windowKey === 'string' ? input.windowKey.trim() : '';
    const resetAt = typeof input.resetAt === 'number' && Number.isFinite(input.resetAt) && input.resetAt > 0 ? input.resetAt : 0;
    if (!provider || !windowKey || !resetAt) return null;
    let accountKey = typeof input.accountKey === 'string' ? input.accountKey.trim() : '';
    if (!accountKey && typeof input.credentialId === 'string' && input.credentialId.trim()) {
      const cred = keyedCredentials(credentials).find((c) => c.id === input.credentialId || c.authIndex === input.credentialId);
      accountKey = cred ? accountKeyForCredential(cred) : credentialIdHash(input.credentialId.trim());
    }
    if (!accountKey) return null;
    const dismissedAt = typeof input.dismissedAt === 'number' && Number.isFinite(input.dismissedAt) && input.dismissedAt > 0
      ? input.dismissedAt
      : now;
    const detectedAt = typeof input.detectedAt === 'number' && Number.isFinite(input.detectedAt) && input.detectedAt > 0
      ? input.detectedAt
      : undefined;
    const inPlace = input.inPlace === true ? true : undefined;
    const candidate: EarlyResetDismissal = {
      provider, accountKey, windowKey, resetAt, dismissedAt,
      ...(detectedAt !== undefined ? { detectedAt } : {}),
      ...(inPlace ? { inPlace } : {}),
    };
    return isValidEarlyResetDismissal(candidate) ? candidate : null;
  }

  return {
    list(): EarlyResetDismissal[] {
      return load();
    },
    dismiss(
      inputs: readonly EarlyResetDismissalInput[],
      credentials: readonly Credential[] = [],
      options: { propagate?: boolean; now?: number } = {},
    ): EarlyResetDismissal[] {
      const now = options.now ?? Date.now();
      const resolved = (Array.isArray(inputs) ? inputs : [])
        .map((input) => resolveInput(input, credentials, now))
        .filter((entry): entry is EarlyResetDismissal => entry !== null);
      const current = load();
      if (!resolved.length) return current;
      const { merged, added } = mergeEarlyResetDismissals(current, resolved);
      if (!added.length) return current;
      cache = merged;
      try {
        writeFileAtomic(filePath(), JSON.stringify(merged, null, 2));
      } catch (err) {
        console.error('[early-resets] could not save dismissals:', err);
      }
      events.emit('change', merged, added);
      if (options.propagate !== false) propagator?.(added);
      return merged;
    },
    records(now = Date.now()): RecordedEarlyReset[] {
      return [...loadRecords(now)].sort((a, b) => b.detectedAt - a.detectedAt);
    },
    record(
      inputs: readonly (RecordedEarlyReset | ActiveEarlyReset)[],
      options: { propagate?: boolean; now?: number } = {},
    ): RecordedEarlyReset[] {
      const now = options.now ?? Date.now();
      const current = loadRecords(now);
      const normalized = (Array.isArray(inputs) ? inputs : [])
        .map((r) => ('credentialId' in r ? toRecord(r) : r))
        .filter((r) => !isProvisionalDip(r, now));
      if (!normalized.length) return current;
      const { merged, added } = mergeRecordedEarlyResets(current, normalized, now);
      if (!added.length && merged.length === current.length) return current;
      recordsCache = merged;
      saveRecords(merged);
      if (added.length) {
        events.emit('records', merged, added);
        if (options.propagate !== false) recordPropagator?.(added);
      }
      return merged;
    },
    /** Removes previously recorded non-zero dips once local history proves they rebounded. */
    retractRebounded(snapshot: UsageSnapshot | null, samples: readonly HistorySample[], now = Date.now()): void {
      if (!snapshot) return;
      const current = loadRecords(now);
      if (!current.length) return;
      const byKey = new Map<string, Credential>();
      for (const c of keyedCredentials(snapshot.credentials)) {
        if (!c.disabled && !c.apiKey) byKey.set(`${c.provider}\0${accountKeyForCredential(c)}`, c);
      }
      const kept = current.filter((rec) => {
        const cred = byKey.get(`${rec.provider}\0${rec.accountKey}`);
        if (!cred) return true;
        return !isReboundedDipInHistory(samples, cred.id, rec.windowKey, rec);
      });
      if (kept.length === current.length) return;
      recordsCache = kept;
      saveRecords(kept);
      events.emit('records', kept, []);
    },
    detected(snapshot: UsageSnapshot | null, samples: readonly HistorySample[], now = Date.now()): ActiveEarlyReset[] {
      if (!snapshot) return [];
      const readAt = Date.parse(snapshot.fetchedAt);
      const eligible = keyedCredentials(snapshot.credentials).filter((c) => !c.disabled && !c.apiKey);
      const providerCounts = new Map<string, number>();
      for (const c of eligible) providerCounts.set(c.provider, (providerCounts.get(c.provider) ?? 0) + 1);
      const accountLabelOf = (c: Credential) => ((providerCounts.get(c.provider) ?? 0) > 1 ? maskEmails(c.label) : undefined);

      const byPair = new Map<string, ActiveEarlyReset>();
      const primaryByProvider = new Map<string, { credentialId: string; detectedAt: number }[]>();

      const buildEntry = (c: Credential, accountKey: string, w: Credential['windows'][number], er: NonNullable<ReturnType<typeof earlyResetFor>>): ActiveEarlyReset => {
        const acctLabel = accountLabelOf(c);
        return {
          provider: c.provider,
          accountKey,
          credentialId: c.id,
          accountId: c.authIndex,
          ...(acctLabel ? { accountLabel: acctLabel } : {}),
          windowKey: w.key,
          label: earlyResetWindowLabel(c.provider, w.key, w.label),
          detectedAt: er.detectedAt,
          previousResetAt: er.previousResetAt,
          newResetAt: er.newResetAt,
          aheadByMs: er.aheadByMs,
          ...(er.previousUsedPercent !== undefined ? { previousUsedPercent: er.previousUsedPercent } : {}),
          ...(er.newUsedPercent !== undefined ? { newUsedPercent: er.newUsedPercent } : {}),
          ...(er.inPlace ? { inPlace: true } : {}),
        };
      };

      const setBest = (c: Credential, accountKey: string, w: Credential['windows'][number], er: NonNullable<ReturnType<typeof earlyResetFor>>) => {
        const pair = `${c.id}\0${w.key}`;
        const existing = byPair.get(pair);
        if (existing) {
          if (sameEarlyReset(
            { provider: existing.provider, accountKey: existing.accountKey, windowKey: existing.windowKey, resetAt: existing.newResetAt, detectedAt: existing.detectedAt, inPlace: existing.inPlace },
            { provider: c.provider, accountKey, windowKey: w.key, resetAt: er.newResetAt, detectedAt: er.detectedAt, inPlace: er.inPlace },
          )) return;
          if (er.detectedAt <= existing.detectedAt) return;
        }
        byPair.set(pair, buildEntry(c, accountKey, w, er));
      };

      // Pass 1: unambiguous local history detection + proxy-reported watermark fallback.
      for (const c of eligible) {
        const accountKey = accountKeyForCredential(c);
        const planSig = c.plan ? `${c.plan.tier}:${c.plan.multiplier ?? ''}` : null;
        for (const w of c.windows) {
          if (isExtraSpendWindow(w.key)) continue;
          const obsAt = windowObservationMs(c, w);
          const er = earlyResetFor(samples, c.id, w.key, w.resetsAt, readAt, now, w.usedPercent, Number.isFinite(obsAt) ? obsAt : null, planSig)
            ?? earlyResetFromWatermark(w.lastReset, w.resetsAt, now);
          if (!er || wasManualCreditSpend(c.id, er.detectedAt, w.key)) continue;
          setBest(c, accountKey, w, er);
          const list = primaryByProvider.get(c.provider) ?? [];
          list.push({ credentialId: c.id, detectedAt: er.detectedAt });
          primaryByProvider.set(c.provider, list);
        }
      }

      // Pass 2: sibling corroboration relaxes 1%->0% noise floor when another account on the same provider reset nearby.
      for (const c of eligible) {
        const siblings = primaryByProvider.get(c.provider)?.filter((p) => p.credentialId !== c.id);
        if (!siblings?.length) continue;
        const accountKey = accountKeyForCredential(c);
        const planSig = c.plan ? `${c.plan.tier}:${c.plan.multiplier ?? ''}` : null;
        for (const w of c.windows) {
          if (isExtraSpendWindow(w.key) || byPair.has(`${c.id}\0${w.key}`)) continue;
          const obsAt = windowObservationMs(c, w);
          const er = earlyResetFor(samples, c.id, w.key, w.resetsAt, readAt, now, w.usedPercent, Number.isFinite(obsAt) ? obsAt : null, planSig, true)
            ?? earlyResetFromWatermark(w.lastReset, w.resetsAt, now, true);
          if (!er || wasManualCreditSpend(c.id, er.detectedAt, w.key)) continue;
          if (!siblings.some((s) => Math.abs(s.detectedAt - er.detectedAt) <= SIBLING_CORROBORATION_WINDOW_MS)) continue;
          setBest(c, accountKey, w, er);
        }
      }

      // Pass 3: union still-current synced records from linked peers, keeping the newest non-rebounded event per window.
      const storedRecords = loadRecords(now);
      if (storedRecords.length) {
        const sortedRecords = [...storedRecords].sort((a, b) => b.detectedAt - a.detectedAt);
        for (const c of eligible) {
          const accountKey = accountKeyForCredential(c);
          for (const w of c.windows) {
            if (isExtraSpendWindow(w.key)) continue;
            const curReset = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
            const match = sortedRecords.find((rec) => rec.provider === c.provider
              && rec.accountKey === accountKey
              && rec.windowKey === w.key
              && (Number.isFinite(curReset) ? sameReset(rec.newResetAt, curReset) : rec.previousResetAt > now)
              && !wasManualCreditSpend(c.id, rec.detectedAt, w.key)
              && !isReboundedDipInHistory(samples, c.id, w.key, rec));
            if (!match) continue;
            setBest(c, accountKey, w, {
              detectedAt: match.detectedAt,
              previousResetAt: match.previousResetAt,
              newResetAt: match.newResetAt,
              aheadByMs: match.aheadByMs,
              previousUsedPercent: match.previousUsedPercent,
              newUsedPercent: match.newUsedPercent,
              inPlace: match.inPlace,
            });
          }
        }
      }
      return [...byPair.values()];
    },
    active(snapshot: UsageSnapshot | null, samples: readonly HistorySample[], now = Date.now()): ActiveEarlyReset[] {
      const dismissals = load();
      return this.detected(snapshot, samples, now).filter((r) => !isEarlyResetDismissed(dismissals, {
        provider: r.provider,
        accountKey: r.accountKey,
        fallbackKeys: [r.credentialId, r.accountId],
        windowKey: r.windowKey,
        resetAt: r.newResetAt,
        detectedAt: r.detectedAt,
        inPlace: r.inPlace,
      }));
    },
    setPropagator(fn: EarlyResetPropagator | null): void {
      propagator = fn;
    },
    setRecordPropagator(fn: EarlyResetRecordPropagator | null): void {
      recordPropagator = fn;
    },
    onChange(listener: (dismissals: EarlyResetDismissal[], added: EarlyResetDismissal[]) => void): () => void {
      events.on('change', listener);
      return () => { events.off('change', listener); };
    },
    onRecordsChange(listener: (records: RecordedEarlyReset[], added: RecordedEarlyReset[]) => void): () => void {
      events.on('records', listener);
      return () => { events.off('records', listener); };
    },
    clearCache(): void {
      cache = null;
      recordsCache = null;
    },
  };
}

export const earlyResets = createEarlyResetStore(
  () => appPaths.earlyResetsFile,
  (id, at, key) => resetCreditLog.wasManualSpend(id, at, key),
  () => appPaths.earlyResetHistoryFile,
);

interface SyncHub {
  broadcastRpc(method: 'dismissEarlyResets' | 'recordEarlyResets', args: unknown[]): void;
  call(id: string, method: 'earlyResetDismissals' | 'dismissEarlyResets' | 'earlyResetRecords' | 'recordEarlyResets', args: unknown[]): Promise<unknown>;
  onOnline(listener: (id: string) => void): () => void;
}

/** Wires local dismissal and detected-reset fan-out (loop-free via strictly-new `added` entries) and reconnect reconciliation across all linked Spillway instances. */
export function attachEarlyResetSync(hub: SyncHub): () => void {
  earlyResets.setPropagator((added) => hub.broadcastRpc('dismissEarlyResets', [added, true]));
  earlyResets.setRecordPropagator((added) => hub.broadcastRpc('recordEarlyResets', [added, true]));
  const offOnline = hub.onOnline((id) => {
    void (async () => {
      const localDismissals = earlyResets.list();
      const remoteDismissals = await hub.call(id, 'earlyResetDismissals', []).catch(() => null);
      if (Array.isArray(remoteDismissals) && remoteDismissals.length > 0) {
        earlyResets.dismiss(remoteDismissals as EarlyResetDismissalInput[], [], { propagate: true });
      }
      if (localDismissals.length > 0) {
        await hub.call(id, 'dismissEarlyResets', [localDismissals, true]).catch(() => undefined);
      }
      const localRecords = earlyResets.records();
      const remoteRecords = await hub.call(id, 'earlyResetRecords', []).catch(() => null);
      if (Array.isArray(remoteRecords) && remoteRecords.length > 0) {
        earlyResets.record(remoteRecords as RecordedEarlyReset[], { propagate: true });
      }
      if (localRecords.length > 0) {
        await hub.call(id, 'recordEarlyResets', [localRecords, true]).catch(() => undefined);
      }
    })();
  });
  return () => {
    earlyResets.setPropagator(null);
    earlyResets.setRecordPropagator(null);
    offOnline();
  };
}
