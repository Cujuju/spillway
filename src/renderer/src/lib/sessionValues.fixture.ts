import type { QuotaWindowSummary } from '@shared/quotaValue';
import { sessionValues, type SessionValues } from './poolCapacity';

type Entry = [credentialId: string, windowKey: string, usdPerFull: number];

/** Plans estimates for `[credentialId, windowKey, usdPerFull]` entries. */
export function summariesOf(entries: Entry[]): QuotaWindowSummary[] {
  return entries.map(([credentialId, windowKey, usdPerFull]) => ({
    credentialId, authIndex: credentialId, provider: 'claude', planLabel: null, windowKey, bucket: 'fiveHour', scoped: false,
    estimate: {
      usdPerFull, medianUsdPerFull: usdPerFull, iqr: [usdPerFull, usdPerFull],
      intervals: 1, observedPercent: 100, observedUsd: usdPerFull, unmatchedIntervals: 0,
    },
  }));
}

export const valuesOf = (entries: Entry[]): SessionValues => sessionValues(summariesOf(entries));