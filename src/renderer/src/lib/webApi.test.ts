import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CLICKHOUSE_CONFIG } from '@shared/clickhouse';
import { EVENTS } from '@shared/ipc';
import type { createWebApi as CreateWebApi } from './webApi';

let createWebApi: typeof CreateWebApi;
beforeEach(async () => {
  vi.resetModules();
  ({ createWebApi } = await import('./webApi'));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('trims omitted credentials and preserves explicit null credentials', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ result: {} }));
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('EventSource', class {});
  const api = createWebApi({ platform: 'linux', hourCycle: 'h23' });
  const config = { ...DEFAULT_CLICKHOUSE_CONFIG, endpoint: 'https://clickhouse.example' };

  await api.clickhouseSave(config, undefined);
  await api.clickhouseSave(config, null);

  expect(fetch.mock.calls.map(([, request]) => JSON.parse(String(request?.body)))).toEqual([
    { args: [config] },
    { args: [config, null] },
  ]);
});

it('delivers notifications without payloads alongside full activity subscriptions', () => {
  let source!: { onmessage(event: { data: string }): void };
  vi.stubGlobal('EventSource', class { constructor() { source = this as never; } });
  const api = createWebApi({ platform: 'linux', hourCycle: 'h23' });
  const notify = vi.fn(), full = vi.fn();
  const stop = api.onActivity(notify, 'notify');
  api.onActivity(full);
  const message = { data: JSON.stringify({ channel: EVENTS.onActivity, payload: { id: 1 } }) };
  source.onmessage(message);
  expect(notify).toHaveBeenCalledWith();
  expect(full).toHaveBeenCalledWith({ id: 1 });
  stop();
  source.onmessage(message);
  expect(notify).toHaveBeenCalledOnce();
  expect(full).toHaveBeenCalledTimes(2);
});

it('reports a resync only when the event stream reopens after a drop', () => {
  let source!: { onopen(): void; onerror(): void };
  vi.stubGlobal('EventSource', class { static CLOSED = 2; readyState = 0; constructor() { source = this as never; } });
  const api = createWebApi({ platform: 'linux', hourCycle: 'h23' });
  const resynced = vi.fn();
  api.onResync(resynced);
  const reset = vi.fn();
  api.onActivityReset(reset);

  source.onopen();
  expect(resynced).not.toHaveBeenCalled();
  source.onerror();
  source.onerror();
  expect(resynced).not.toHaveBeenCalled();
  source.onopen();
  expect(resynced).toHaveBeenCalledOnce();
  expect(reset).toHaveBeenCalledOnce();
});

describe('a server that forgot this browser', () => {
  function openPage(answers: { rpc?: number; status: () => Response | Promise<Response> }) {
    vi.useFakeTimers();
    const sources: { readyState: number; onopen(): void; onerror(): void; onmessage(event: { data: string }): void }[] = [];
    vi.stubGlobal('EventSource', class { static CLOSED = 2; readyState = 0; constructor() { sources.push(this as never); } });
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });
    const fetch = vi.fn(async (url: string) => (url === '/api/auth/status'
      ? answers.status() : Response.json({ error: { message: 'Unauthorized' } }, { status: answers.rpc ?? 401 })));
    vi.stubGlobal('fetch', fetch);
    return { api: createWebApi({ platform: 'linux', hourCycle: 'h23' }), source: sources[0]!, sources, reload, checks: () => fetch.mock.calls.filter(([url]) => url === '/api/auth/status').length };
  }
  const signedOut = () => Response.json({ authenticated: false });

  it('reloads once when calls are refused', async () => {
    const { api, reload } = openPage({ status: signedOut });
    await expect(Promise.all([api.proxyStatus(), api.getSettings()])).rejects.toThrow('Unauthorized');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('reloads when the event stream is refused, not while it is reconnecting', async () => {
    const { source, reload, checks } = openPage({ status: signedOut });
    source.onerror();
    await vi.advanceTimersByTimeAsync(0);
    expect(checks()).toBe(0);
    source.readyState = 2;
    source.onerror();
    await vi.advanceTimersByTimeAsync(0);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('waits for a server that is not answering, and follows its events again when still signed in', async () => {
    let answer = (): Response | Promise<Response> => Promise.reject(new TypeError('Failed to fetch'));
    const { api, source, sources, reload, checks } = openPage({ status: () => answer() });
    const status = vi.fn();
    api.onProxyStatus(status);
    const resynced = vi.fn();
    api.onResync(resynced);
    source.readyState = 2;
    source.onerror();
    await vi.advanceTimersByTimeAsync(0);
    answer = () => new Response(null, { status: 502 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect([checks(), reload.mock.calls.length]).toEqual([2, 0]);
    answer = () => Response.json({ authenticated: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect([checks(), reload.mock.calls.length, sources.length]).toEqual([3, 0, 2]);
    sources[1]!.onopen();
    expect(resynced).toHaveBeenCalledOnce();
    sources[1]!.onmessage({ data: JSON.stringify({ channel: 'proxy:status-changed', payload: 'running' }) });
    expect(status).toHaveBeenCalledWith('running');
    answer = signedOut;
    sources[1]!.readyState = 2;
    sources[1]!.onerror();
    await vi.advanceTimersByTimeAsync(0);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('keeps the page when a call fails for another reason', async () => {
    const { api, reload, checks } = openPage({ rpc: 500, status: signedOut });
    await expect(api.proxyStatus()).rejects.toThrow('Unauthorized');
    await vi.advanceTimersByTimeAsync(0);
    expect([checks(), reload.mock.calls.length]).toEqual([0, 0]);
  });
});
