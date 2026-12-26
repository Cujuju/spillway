import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_CLICKHOUSE_CONFIG } from '@shared/clickhouse';
import { createWebApi } from './webApi';

afterEach(() => vi.unstubAllGlobals());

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

it('reports a resync only when the event stream reopens after a drop', () => {
  let source!: { onopen(): void; onerror(): void };
  vi.stubGlobal('EventSource', class { constructor() { source = this as never; } });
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
