import { afterEach, expect, it, vi } from 'vitest';
import { management, UsageRefreshError } from './managementClient';

afterEach(() => vi.unstubAllGlobals());

it('reports per-account failures from HTTP 200 and preserves successful account data', async () => {
  management.configure('http://127.0.0.1:8317', 'test-management');
  const fetch = vi.fn(async () => new Response(JSON.stringify({
    credentials: [{ id: 'a', provider: 'claude', windows: [{ key: 'five_hour', used_percent: 42 }] }],
    errors: { 'failed-account': 'HTTP 429', 'another-account': 'HTTP 429' },
  })));
  vi.stubGlobal('fetch', fetch);
  const error = await management.refreshUsage().catch((err: unknown) => err);
  expect(error).toBeInstanceOf(UsageRefreshError);
  const failure = error as UsageRefreshError;
  expect(failure.message).toBe('Usage lookup rate-limited for 2 accounts. Try again in a few minutes.');
  expect(failure.message).not.toContain('failed-account');
  expect(failure.snapshot.credentials[0]?.windows[0]?.usedPercent).toBe(42);
});

it('names matched accounts, omits cached-quota wording without readings, and translates raw Claude 429 errors', async () => {
  management.configure('http://127.0.0.1:8317', 'test-management');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    credentials: [
      { id: 'claude-a.json', label: 'cujuju.foo', provider: 'claude', windows: [{ key: 'five_hour', used_percent: 87 }] },
      { id: 'claude-b.json', label: 'pm.me', provider: 'claude', windows: [] },
    ],
    errors: { 'claude-a.json': 'fetch Claude OAuth usage: Claude OAuth request failed with status 429' },
  }))));
  const withCached = await management.refreshUsage().catch((err: unknown) => err) as UsageRefreshError;
  expect(withCached.message).toBe('Usage lookup rate-limited for cujuju.foo. Showing cached quota; try again in a few minutes.');

  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    credentials: [
      { id: 'claude-a.json', label: 'cujuju.foo', provider: 'claude', windows: [] },
    ],
    errors: { 'claude-a.json': 'fetch Claude OAuth usage: Claude OAuth request failed with status 429' },
  }))));
  const withoutCached = await management.refreshUsage().catch((err: unknown) => err) as UsageRefreshError;
  expect(withoutCached.message).toBe('Usage lookup rate-limited for cujuju.foo. Try again in a few minutes.');

  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    credentials: [
      { id: 'claude-a.json', label: 'cujuju.foo', provider: 'claude', windows: [] },
      { id: 'claude-b.json', label: 'pm.me', provider: 'claude', windows: [] },
    ],
    errors: {
      'claude-a.json': 'fetch Claude OAuth usage: Claude OAuth request failed with status 429',
      'claude-b.json': 'HTTP 500',
    },
  }))));
  const mixed = await management.refreshUsage().catch((err: unknown) => err) as UsageRefreshError;
  expect(mixed.message).toBe('Could not refresh cujuju.foo, pm.me: rate-limited by provider; HTTP 500');
});

it('returns successful refreshes normally and targets the selected account', async () => {
  management.configure('http://127.0.0.1:8317', 'test-management');
  const fetch = vi.fn(async () => new Response(JSON.stringify({ strategy: 'soonest-reset', credentials: [], errors: {} })));
  vi.stubGlobal('fetch', fetch);
  expect(await management.refreshUsage('a')).toMatchObject({ strategy: 'soonest-reset', credentials: [] });
  expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:8317/v8/management/usage/refresh', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ auth_index: 'a' }),
  }));
});

it('redeems the explicit grant without replacing it with a default, while Codex omits selection', async () => {
  management.configure('http://127.0.0.1:8317', 'test-management');
  const fetch = vi.fn(async () => new Response(JSON.stringify({ code: 'reset', usage: { credentials: [] } })));
  vi.stubGlobal('fetch', fetch);
  await expect(management.useResetCredit('claude-account', 'fable-grant')).resolves.toMatchObject({ outcome: 'reset' });
  expect(fetch).toHaveBeenLastCalledWith('http://127.0.0.1:8317/v8/management/usage/reset-credit', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ auth_index: 'claude-account', grant_id: 'fable-grant' }),
  }));
  await management.useResetCredit('codex-account');
  expect(fetch).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ body: JSON.stringify({ auth_index: 'codex-account' }) }));
});

it('reports a spent reset when its follow-up lookup fails instead of claiming the limits were read', async () => {
  management.configure('http://127.0.0.1:8317', 'test-management');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 'reset', refresh_error: 'upstream unavailable', usage: { credentials: [] } }))));
  const failure = await management.useResetCredit('claude-account', 'fable-grant').catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(UsageRefreshError);
  expect((failure as UsageRefreshError).message).toBe('Reset applied, but usage refresh failed. Refresh usage before spending another.');
  expect((failure as UsageRefreshError).snapshot.credentials).toEqual([]);
});
