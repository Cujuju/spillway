import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import {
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
import { earlyResetFor, earlyResetFromWatermark, isExtraSpendWindow, sameReset, windowObservationMs } from '@shared/usageWindows';
import { appPaths } from './paths';
import { credentialIdHash } from './planAccounts';
import { resetCreditLog } from './resetCreditLog';
import { writeFileAtomic } from './settingsStore';

/** Sibling accounts on the same provider corroborated within this window relax the 1%→0% noise floor. */
const SIBLING_CORROBORATION_WINDOW_MS = 15 * 60_000;

/** Cross-machine stable, privacy-safe account key matching `planAccounts.ts`. */
export function accountKeyForCredential(c: Pick<Credential, 'id' | 'provider' | 'email' | 'accountKey'>): string {
  if (c.accountKey) return c.accountKey;
  const login = c.email?.trim().toLowerCase();
  if (login) return createHash('sha256').update(JSON.stringify([c.provider, login])).digest('hex');
  return credentialIdHash(c.id);
}

/** Stamps cross-machine `accountKey` onto every credential without exposing raw emails. */
export function stampAccountKeys(snapshot: UsageSnapshot): UsageSnapshot {
  return {
    ...snapshot,
    credentials: snapshot.credentials.map((c) => (c.accountKey ? c : { ...c, accountKey: accountKeyForCredential(c) })),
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

  function loadRecords(): RecordedEarlyReset[] {
    recordsCache ??= readRecords(historyFilePath());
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
      const cred = credentials.find((c) => c.id === input.credentialId || c.authIndex === input.credentialId);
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
    records(): RecordedEarlyReset[] {
      return [...loadRecords()].sort((a, b) => b.detectedAt - a.detectedAt);
    },
    record(
      inputs: readonly (RecordedEarlyReset | ActiveEarlyReset)[],
      options: { propagate?: boolean; now?: number } = {},
    ): RecordedEarlyReset[] {
      const now = options.now ?? Date.now();
      const current = loadRecords();
      const normalized = (Array.isArray(inputs) ? inputs : []).map((r) => ('credentialId' in r ? toRecord(r) : r));
      if (!normalized.length) return current;
      const { merged, added } = mergeRecordedEarlyResets(current, normalized, now);
      if (!added.length) return current;
      recordsCache = merged;
      const file = historyFilePath();
      if (file) {
        try {
          writeFileAtomic(file, JSON.stringify(merged, null, 2));
        } catch (err) {
          console.error('[early-resets] could not save history:', err);
        }
      }
      events.emit('records', merged, added);
      if (options.propagate !== false) recordPropagator?.(added);
      return merged;
    },
    detected(snapshot: UsageSnapshot | null, samples: readonly HistorySample[], now = Date.now()): ActiveEarlyReset[] {
      if (!snapshot) return [];
      const readAt = Date.parse(snapshot.fetchedAt);
      const eligible = snapshot.credentials.filter((c) => !c.disabled && !c.apiKey);
      const providerCounts = new Map<string, number>();
      for (const c of eligible) providerCounts.set(c.provider, (providerCounts.get(c.provider) ?? 0) + 1);
      const accountLabelOf = (c: Credential) => ((providerCounts.get(c.provider) ?? 0) > 1 ? maskEmails(c.label) : undefined);

      const out: ActiveEarlyReset[] = [];
      const seenPairs = new Set<string>();
      const primaryByProvider = new Map<string, { credentialId: string; detectedAt: number }[]>();

      const push = (c: Credential, accountKey: string, w: Credential['windows'][number], er: NonNullable<ReturnType<typeof earlyResetFor>>) => {
        const pair = `${c.id}\0${w.key}`;
        if (seenPairs.has(pair)) return;
        seenPairs.add(pair);
        const acctLabel = accountLabelOf(c);
        out.push({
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
        });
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
          push(c, accountKey, w, er);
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
          if (isExtraSpendWindow(w.key) || seenPairs.has(`${c.id}\0${w.key}`)) continue;
          const obsAt = windowObservationMs(c, w);
          const er = earlyResetFor(samples, c.id, w.key, w.resetsAt, readAt, now, w.usedPercent, Number.isFinite(obsAt) ? obsAt : null, planSig, true)
            ?? earlyResetFromWatermark(w.lastReset, w.resetsAt, now, true);
          if (!er || wasManualCreditSpend(c.id, er.detectedAt, w.key)) continue;
          if (!siblings.some((s) => Math.abs(s.detectedAt - er.detectedAt) <= SIBLING_CORROBORATION_WINDOW_MS)) continue;
          push(c, accountKey, w, er);
        }
      }

      // Pass 3: union still-current synced records from linked peers (covers sleep/offline gaps on this machine).
      const storedRecords = loadRecords();
      if (storedRecords.length) {
        for (const c of eligible) {
          const accountKey = accountKeyForCredential(c);
          for (const w of c.windows) {
            if (isExtraSpendWindow(w.key) || seenPairs.has(`${c.id}\0${w.key}`)) continue;
            const curReset = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
            const match = [...storedRecords]
              .sort((a, b) => b.detectedAt - a.detectedAt)
              .find((rec) => rec.provider === c.provider
                && rec.accountKey === accountKey
                && rec.windowKey === w.key
                && (Number.isFinite(curReset) ? sameReset(rec.newResetAt, curReset) : rec.previousResetAt > now)
                && !wasManualCreditSpend(c.id, rec.detectedAt, w.key));
            if (!match) continue;
            if (out.some((existing) => sameEarlyReset(
              { provider: existing.provider, accountKey: existing.accountKey, windowKey: existing.windowKey, resetAt: existing.newResetAt, detectedAt: existing.detectedAt, inPlace: existing.inPlace },
              { provider: match.provider, accountKey: match.accountKey, windowKey: match.windowKey, resetAt: match.newResetAt, detectedAt: match.detectedAt, inPlace: match.inPlace },
            ))) continue;
            push(c, accountKey, w, {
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
      return out;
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
