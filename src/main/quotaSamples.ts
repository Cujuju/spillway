import type { HistorySample } from '@shared/types';
import type { Request } from './activityProtocol';
import type { QuotaContext } from './quotaValue';

// HistoryStore replaces the array on every append, reset or trim. Other callers may mutate theirs.
const snapshots = new WeakSet<HistorySample[]>();
export function quotaSnapshot(samples: HistorySample[]): HistorySample[] {
  snapshots.add(samples);
  return samples;
}
export const isQuotaSnapshot = (samples: HistorySample[]) => snapshots.has(samples);

function context(request: Request): QuotaContext | undefined {
  switch (request.method) {
    case 'planMeasurements':
    case 'planWindows': return request.args[0];
    case 'compare':
    case 'sessionUsage': return request.args[1];
    default: return undefined;
  }
}

/** One ordered channel per worker. Keep full requests in the replay queue and compress only at send time. */
export function createQuotaSender() {
  let sent: HistorySample[] | undefined;
  return (request: Request): Request => {
    if (request.method === 'clear') sent = undefined;
    const quota = context(request);
    if (!quota || !isQuotaSnapshot(quota.samples)) return request;
    if (sent !== quota.samples) {
      sent = quota.samples;
      return { ...request, quotaSamples: 'replace' };
    }
    const args = request.args.map(arg => arg === quota ? { ...quota, samples: [] } : arg);
    return { ...request, args, quotaSamples: 'reuse' } as Request;
  };
}

/** Restore only the private copy delivered by structured clone. Credentials always travel with the request. */
export function createQuotaReceiver() {
  let held: HistorySample[] | undefined;
  return (request: Request): void => {
    if (request.method === 'clear') held = undefined;
    if (!request.quotaSamples) return;
    const quota = context(request);
    if (!quota) throw new Error('Missing quota context');
    if (request.quotaSamples === 'replace') held = quotaSnapshot(quota.samples);
    else if (held) quota.samples = held;
    else throw new Error('Missing quota history snapshot');
  };
}
