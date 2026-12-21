import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { OAuthStart, OAuthStatus } from '@shared/types';
import { createOAuthSession, OAUTH_TIMEOUT_MESSAGE, POLL_MS, pollWindowMs, type OAuthSessionApi, type OAuthSessionStep } from './oauthSession';

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const redirect = (state: string): OAuthStart => ({ state, url: 'https://x', flow: 'redirect' });
const device = (state: string, expiresInSec: number): OAuthStart => ({ state, url: 'https://v', flow: 'device', userCode: 'ABCD', expiresInSec });

function harness(api: Partial<OAuthSessionApi>) {
  const steps: OAuthSessionStep[] = [];
  const full: OAuthSessionApi = {
    start: vi.fn(async () => redirect('s1')),
    status: vi.fn(async (): Promise<OAuthStatus> => ({ status: 'wait' })),
    cancel: vi.fn(async () => undefined),
    submit: vi.fn(async () => undefined),
    ...api,
  };
  return { api: full, steps, session: createOAuthSession(full, (s) => steps.push(s)), last: () => steps.at(-1) };
}

it('polls until the proxy saves the login', async () => {
  const h = harness({ status: vi.fn().mockResolvedValueOnce({ status: 'wait' }).mockResolvedValue({ status: 'ok' }) });
  await h.session.start({ provider: 'codex' });
  expect(h.last()).toMatchObject({ kind: 'waiting', provider: 'codex' });
  await vi.advanceTimersByTimeAsync(POLL_MS * 2);
  expect(h.last()).toEqual({ kind: 'done', provider: 'codex' });
  await vi.advanceTimersByTimeAsync(POLL_MS * 3);
  expect(h.api.status).toHaveBeenCalledTimes(2);
});

it('drops a late status from a replaced sign-in', async () => {
  const late = deferred<OAuthStatus>();
  const h = harness({
    start: vi.fn().mockResolvedValueOnce(redirect('old')).mockResolvedValueOnce(redirect('new')),
    status: vi.fn((state: string) => (state === 'old' ? late.promise : Promise.resolve({ status: 'wait' as const }))),
  });
  await h.session.start({ provider: 'claude' });
  await vi.advanceTimersByTimeAsync(POLL_MS);
  await h.session.start({ provider: 'claude', remote: true });
  expect(h.api.cancel).toHaveBeenCalledWith('old');
  late.resolve({ status: 'error', error: 'stale' });
  await vi.advanceTimersByTimeAsync(POLL_MS);
  expect(h.last()).toMatchObject({ kind: 'waiting', session: { state: 'new' } });
  expect(h.api.status).toHaveBeenLastCalledWith('new');
});

it('releases a session that arrives after the dialog closed', async () => {
  const pending = deferred<OAuthStart>();
  const h = harness({ start: vi.fn(() => pending.promise) });
  const started = h.session.start({ provider: 'codex', remote: true });
  h.session.dispose();
  pending.resolve(device('late', 900));
  await started;
  expect(h.api.cancel).toHaveBeenCalledWith('late');
  await vi.advanceTimersByTimeAsync(POLL_MS * 3);
  expect(h.api.status).not.toHaveBeenCalled();
  expect(h.last()).toEqual({ kind: 'starting', provider: 'codex' });
});

it('ignores a paste failure from a sign-in that was replaced', async () => {
  const paste = deferred<void>();
  const h = harness({
    start: vi.fn().mockResolvedValueOnce(redirect('old')).mockResolvedValueOnce(redirect('new')),
    submit: vi.fn(() => paste.promise),
  });
  await h.session.start({ provider: 'claude' });
  const submitted = h.session.submit('code#old');
  await h.session.start({ provider: 'claude' });
  paste.reject(new Error('stale'));
  await expect(submitted).resolves.toBe(false);
});

it('gives a device code its lifetime plus the exchange budget, and checks status once more before timing out', async () => {
  // Approved as the 1 s code expired; the proxy's exchange then takes 20 s, inside its 30 s budget.
  const savedAt = Date.now() + 21_000;
  const h = harness({
    start: vi.fn(async () => device('d', 1)),
    status: vi.fn(async (): Promise<OAuthStatus> => (Date.now() >= savedAt ? { status: 'ok' } : { status: 'wait' })),
  });
  await h.session.start({ provider: 'codex', remote: true });
  await vi.advanceTimersByTimeAsync(pollWindowMs(device('d', 1)) + POLL_MS);
  expect(h.last()).toEqual({ kind: 'done', provider: 'codex' });
  expect(h.api.cancel).not.toHaveBeenCalled();
});

it('times out and releases the session after the poll window', async () => {
  const h = harness({});
  await h.session.start({ provider: 'claude' });
  await vi.advanceTimersByTimeAsync(pollWindowMs(redirect('s1')) + POLL_MS);
  expect(h.last()).toEqual({ kind: 'error', provider: 'claude', message: OAUTH_TIMEOUT_MESSAGE });
  expect(h.api.cancel).toHaveBeenCalledWith('s1');
});

it('releases the proxy session when a status read fails', async () => {
  const h = harness({ status: vi.fn().mockRejectedValue(new Error('network down')) });
  await h.session.start({ provider: 'codex', remote: true });
  await vi.advanceTimersByTimeAsync(POLL_MS);
  expect(h.last()).toEqual({ kind: 'error', provider: 'codex', message: 'network down' });
  expect(h.api.cancel).toHaveBeenCalledWith('s1');
});

it('reads status one at a time and times out a read stalled past the deadline', async () => {
  const stalled = deferred<OAuthStatus>();
  const h = harness({ status: vi.fn(() => stalled.promise) });
  await h.session.start({ provider: 'claude' });
  await vi.advanceTimersByTimeAsync(pollWindowMs(redirect('s1')) + POLL_MS * 2);
  expect(h.api.status).toHaveBeenCalledOnce();
  expect(h.last()).toEqual({ kind: 'error', provider: 'claude', message: OAUTH_TIMEOUT_MESSAGE });
  expect(h.api.cancel).toHaveBeenCalledWith('s1');
  stalled.resolve({ status: 'ok' });
  await vi.advanceTimersByTimeAsync(POLL_MS);
  expect(h.last()).toEqual({ kind: 'error', provider: 'claude', message: OAUTH_TIMEOUT_MESSAGE });
});

it('reports whether a paste applied to the current sign-in', async () => {
  const paste = deferred<void>();
  const h = harness({
    start: vi.fn().mockResolvedValueOnce(redirect('old')).mockResolvedValueOnce(redirect('new')),
    submit: vi.fn(() => paste.promise),
  });
  await h.session.start({ provider: 'claude' });
  const submitted = h.session.submit('code#old');
  await h.session.start({ provider: 'claude' });
  paste.resolve();
  await expect(submitted).resolves.toBe(false);
  vi.mocked(h.api.submit).mockResolvedValue(undefined);
  await expect(h.session.submit('code#new')).resolves.toBe(true);
});

it('waits out an exchange that uses the whole budget after approval at expiry', async () => {
  // Copilot: approved as the code expired, then two sequential requests that each run to their 30 s bound.
  const copilotExchangeMs = 2 * 30_000;
  const savedAt = Date.now() + 1_000 + copilotExchangeMs;
  const h = harness({
    start: vi.fn(async () => device('d', 1)),
    status: vi.fn(async (): Promise<OAuthStatus> => (Date.now() >= savedAt ? { status: 'ok' } : { status: 'wait' })),
  });
  await h.session.start({ provider: 'github-copilot', remote: true });
  await vi.advanceTimersByTimeAsync(pollWindowMs(device('d', 1)) + POLL_MS);
  expect(h.last()).toEqual({ kind: 'done', provider: 'github-copilot' });
  expect(h.api.cancel).not.toHaveBeenCalled();
});

it('finishes immediately when the proxy already bound a CLI login', async () => {
  const h = harness({
    start: vi.fn(async (): Promise<OAuthStart> => ({ state: 'cli-1', url: '', flow: 'complete' })),
  });
  await h.session.start({ provider: 'antigravity-cli' });
  expect(h.last()).toEqual({ kind: 'done', provider: 'antigravity-cli' });
  await vi.advanceTimersByTimeAsync(POLL_MS * 3);
  expect(h.api.status).not.toHaveBeenCalled();
  expect(h.api.cancel).not.toHaveBeenCalled();
});
