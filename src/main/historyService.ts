import { on, once } from 'node:events';
import type { OlderBuckets, OlderRead } from '@shared/activityOlder';
import type { ActivityMethods, EvalMethods, TestPlanReply } from './activityProtocol';
import type { ActivityRpc } from './activityRpc';
import { activityLog, makeReaderRpc } from './activityService';
import { credentialsFor } from './clickhouseService';
import type { PlanAccounts } from './planAccounts';
import type { QuotaContext } from './quotaValue';

export type ReadMethod = 'driftQuery' | 'canaryResults' | 'page' | 'day' | 'daySummaries' | 'totalsList' | 'thinking'
  | 'compare' | 'waste' | 'health' | 'coverage' | 'traceQuery' | 'traceAttempts' | 'evalList' | 'thinkingTests';
let reader: ActivityRpc | undefined;
let active: ActivityRpc | undefined;
let generation = 0;
let stopped = new AbortController();
let pending: Promise<OlderRead<OlderBuckets>> | undefined;
// Keep the cache through brief navigation away from Activity.
const IDLE_MS = 5 * 60_000;
let idle: NodeJS.Timeout | undefined;

export function updateHistoryPrices(prices: Parameters<ActivityMethods['setPrices']>[0]) {
  const current = reader;
  void current?.call('setPrices', prices).catch(() => {
    if (current === reader) stopHistory();
  });
}

export function stopHistory() {
  generation++;
  stopped.abort();
  stopped = new AbortController();
  clearTimeout(idle);
  reader?.cancel();
  active = reader = pending = undefined;
}

export function activityRead<K extends ReadMethod>(method: K, ...args: Parameters<(ActivityMethods & EvalMethods)[K]>) {
  const current = active;
  if (!current) return activityLog.call(method, ...args);
  return current.call(method, ...args).catch(error => {
    // A configuration change or failed refresh cancels queued reads.
    if (current === active) throw error;
    return activityLog.call(method, ...args);
  });
}

let planId = 0;
let transcriptReader: ActivityRpc | undefined;
export function cancelTranscriptRead() {
  transcriptReader?.cancel();
  transcriptReader = undefined;
}
/** Fetching sampled exchanges must leave the history worker available to serve other views. */
export async function prepareThinkingTest(req: Parameters<ActivityMethods['thinkingTestPrepare']>[0]) {
  cancelTranscriptRead();
  if (req.source === 'claude-code') {
    // Scan only this instance's retained turns, away from the writer and shared-history reader.
    const local = transcriptReader = makeReaderRpc();
    local.on('failure', () => local.cancel());
    local.start();
    try {
      return await local.call('thinkingTestPrepare', req);
    } catch (error) {
      if (local !== transcriptReader) return null;
      throw error;
    } finally {
      if (local === transcriptReader) transcriptReader = undefined;
      await local.close().catch(() => local.cancel());
    }
  }
  const current = active;
  if (!current) return activityLog.call('thinkingTestPrepare', req);
  const id = ++planId;
  const replies = on(current, 'test-prepared', { signal: stopped.signal });
  try {
    await current.call('historyTestPrepare', id, req);
    for await (const [reply] of replies as AsyncIterable<[TestPlanReply]>) {
      if (reply.id !== id) continue;
      if ('error' in reply) throw new Error(reply.error);
      return reply.prepared;
    }
    throw new Error('Thinking test planning canceled');
  } finally {
    await replies.return?.();
  }
}

export async function historyNames(ids: string[]) {
  const local = await activityLog.call('names', ids);
  if (!active || !Array.isArray(ids)) return local;
  const current = active;
  const remote = await current.call('names', ids).catch(() => ({}));
  return current === active ? { ...remote, ...local } : local;
}

async function refresh(accounts: PlanAccounts, credentials: QuotaContext['credentials'], current: number): Promise<OlderRead<OlderBuckets>> {
  try {
    const { config } = await activityLog.call('clickhouseStatus');
    if (!config.enabled || current !== generation) return { state: 'off' };
    if (!reader) {
      const { sourceId: local } = await activityLog.call('activityOlderBoundaries');
      if (current !== generation) return { state: 'off' };
      reader = makeReaderRpc({ config, local, credentials: credentialsFor(config) });
      reader.on('failure', () => {
        const reset = !!active;
        stopHistory();
        if (reset) activityLog.emit('reset');
      });
      reader.start();
    }
    const target = reader;
    const [[fetched]] = await Promise.all([once(target, 'history-fetched', { signal: stopped.signal }), target.call('historyFetch')]) as [[{ error?: string }], void];
    if (current !== generation) return { state: 'off' };
    if (fetched.error !== undefined) throw new Error(fetched.error);
    const result = await target.call('historyMerge', accounts, credentials);
    if (current !== generation) return { state: 'off' };
    const reset = active !== reader || result.changed;
    active = reader;
    if (reset) activityLog.emit('reset');
    return { state: 'ok', buckets: result.buckets, truncated: false };
  } catch {
    // The reader keeps its merged tables for the next poll; a dead worker's `failure` replaces it.
    if (current === generation && active) {
      active = undefined;
      activityLog.emit('reset');
    }
    return { state: 'unavailable', error: 'ClickHouse history is unavailable. Showing this device only.' };
  }
}

export function syncHistory(accounts: PlanAccounts, credentials: QuotaContext['credentials']) {
  if (pending) return pending;
  // A first fill can outlast the idle limit, so idling starts when the sync ends.
  clearTimeout(idle);
  const current = generation;
  return pending = refresh(accounts, credentials, current).finally(() => {
    if (current !== generation) return;
    pending = undefined;
    idle = setTimeout(stopHistory, IDLE_MS).unref();
  });
}
