import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import {
  earlyResetWindowLabel,
  isEarlyResetDismissed,
  isValidEarlyResetDismissal,
  MAX_DISMISSED_EARLY_RESETS,
  mergeEarlyResetDismissals,
  type ActiveEarlyReset,
  type EarlyResetDismissal,
  type EarlyResetDismissalInput,
} from '@shared/earlyResets';
import type { Credential, HistorySample, UsageSnapshot } from '@shared/types';
import { earlyResetFor, isExtraSpendWindow, windowObservationMs } from '@shared/usageWindows';
import { appPaths } from './paths';
import { credentialIdHash } from './planAccounts';
import { resetCreditLog } from './resetCreditLog';
import { writeFileAtomic } from './settingsStore';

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

export type EarlyResetPropagator = (added: EarlyResetDismissal[]) => void;

export function createEarlyResetStore(
  filePath: () => string,
  wasManualCreditSpend: (credentialId: string, detectedAt: number, windowKey?: string) => boolean = (id, at, key) => resetCreditLog.wasManualSpend(id, at, key),
) {
  const events = new EventEmitter();
  let cache: EarlyResetDismissal[] | null = null;
  let propagator: EarlyResetPropagator | null = null;

  function load(): EarlyResetDismissal[] {
    cache ??= readDismissals(filePath());
    return cache;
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
    detected(snapshot: UsageSnapshot | null, samples: readonly HistorySample[], now = Date.now()): ActiveEarlyReset[] {
      if (!snapshot) return [];
      const readAt = Date.parse(snapshot.fetchedAt);
      const out: ActiveEarlyReset[] = [];
      for (const c of snapshot.credentials) {
        if (c.disabled || c.apiKey) continue;
        const accountKey = accountKeyForCredential(c);
        const planSig = c.plan ? `${c.plan.tier}:${c.plan.multiplier ?? ''}` : null;
        for (const w of c.windows) {
          if (isExtraSpendWindow(w.key)) continue;
          const obsAt = windowObservationMs(c, w);
          const er = earlyResetFor(samples, c.id, w.key, w.resetsAt, readAt, now, w.usedPercent, Number.isFinite(obsAt) ? obsAt : null, planSig);
          if (!er) continue;
          if (wasManualCreditSpend(c.id, er.detectedAt, w.key)) continue;
          out.push({
            provider: c.provider,
            accountKey,
            credentialId: c.id,
            accountId: c.authIndex,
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
    onChange(listener: (dismissals: EarlyResetDismissal[], added: EarlyResetDismissal[]) => void): () => void {
      events.on('change', listener);
      return () => { events.off('change', listener); };
    },
    clearCache(): void {
      cache = null;
    },
  };
}

export const earlyResets = createEarlyResetStore(() => appPaths.earlyResetsFile);

interface SyncHub {
  broadcastRpc(method: 'dismissEarlyResets', args: unknown[]): void;
  call(id: string, method: 'earlyResetDismissals' | 'dismissEarlyResets', args: unknown[]): Promise<unknown>;
  onOnline(listener: (id: string) => void): () => void;
}

/** Wires local dismissal fan-out (multi-hop, loop-free via strictly-new `added` entries) and reconnect reconciliation across all linked Spillway instances. */
export function attachEarlyResetSync(hub: SyncHub): () => void {
  earlyResets.setPropagator((added) => hub.broadcastRpc('dismissEarlyResets', [added, true]));
  const offOnline = hub.onOnline((id) => {
    void (async () => {
      const local = earlyResets.list();
      const remote = await hub.call(id, 'earlyResetDismissals', []).catch(() => null);
      if (Array.isArray(remote) && remote.length > 0) {
        earlyResets.dismiss(remote as EarlyResetDismissalInput[], [], { propagate: true });
      }
      if (local.length > 0) {
        await hub.call(id, 'dismissEarlyResets', [local, true]).catch(() => undefined);
      }
    })();
  });
  return () => {
    earlyResets.setPropagator(null);
    offOnline();
  };
}
