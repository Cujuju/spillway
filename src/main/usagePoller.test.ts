import { afterEach, expect, it, vi } from 'vitest';
import type { Credential } from '@shared/types';
vi.mock('./historyStore', () => ({ history: { add: vi.fn(), all: vi.fn(() => []) } }));
vi.mock('./resetCreditLog', () => ({ resetCreditLog: { observe: vi.fn(), use: vi.fn(), wasManualSpend: vi.fn(() => false) } }));
vi.mock('./managementClient', async (original) => ({
  ...await original<typeof import('./managementClient')>(),
  management: { usage: vi.fn(), refreshUsage: vi.fn(), useResetCredit: vi.fn(), startWindow: vi.fn() },
}));
vi.mock('./proxySupervisor', () => ({ proxy: { isRunning: () => true } }));
vi.mock('./settingsStore', () => ({ getSettings: vi.fn(), writeFileAtomic: vi.fn() }));
vi.mock('./usageEvents', () => ({ diffUsage: vi.fn(() => []) }));
const { usage, usageNotice } = await import('./usagePoller');
const { diffUsage } = await import('./usageEvents');
const { history } = await import('./historyStore');
const { management, ManagementError, UsageRefreshError } = await import('./managementClient');
const { getSettings } = await import('./settingsStore');
const { resetCreditLog } = await import('./resetCreditLog');
const snapshot = { strategy: 'soonest-reset', fetchedAt: new Date().toISOString(), credentials: [] };
const newer = { ...snapshot, strategy: 'newer' };
usage.on('error', () => undefined);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => { usage.removeAllListeners('snapshot'); vi.clearAllMocks(); });
it.each([
  { scoped: false, hit: 'Switching to the next account.', reset: 'The account is available again.' },
  { scoped: true, hit: 'No reset time reported.', reset: '' },
])('words limit notices for scoped=$scoped windows', ({ scoped, hit, reset }) => {
  vi.mocked(getSettings).mockReturnValue({ notifications: { limitHit: true, limitReset: true }, dashboard: { showEmails: true } } as ReturnType<typeof getSettings>);
  const credential = { label: 'a' } as Credential;
  expect(usageNotice({ kind: 'limitHit', credential, windowLabel: 'Overage', scoped, resetsAt: null })?.body).toBe(hit);
  expect(usageNotice({ kind: 'limitReset', credential, windowKey: 'overage', windowLabel: 'Overage', scoped })?.body).toBe(reset);
});

it('coalesces triggers during a poll into one follow-up after it completes', async () => {
  let complete!: (value: typeof snapshot) => void;
  vi.mocked(management.usage).mockImplementationOnce(() => new Promise((r) => { complete = r; }))
    .mockResolvedValue(snapshot as Awaited<ReturnType<typeof management.usage>>);
  const first = usage.poll();
  await usage.poll();
  await usage.poll();
  expect(management.usage).toHaveBeenCalledTimes(1);
  complete(snapshot);
  await first;
  await vi.waitFor(() => expect(management.usage).toHaveBeenCalledTimes(2));
});

it('discards a cache read that returns after a newer refresh and polls again', async () => {
  const pending = deferred<typeof snapshot>();
  vi.mocked(management.usage).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(newer);
  vi.mocked(management.refreshUsage).mockResolvedValueOnce(newer);
  const published = vi.fn();
  usage.on('snapshot', published);
  const read = usage.poll();
  await usage.refresh();
  pending.resolve(snapshot);
  await read;
  await vi.waitFor(() => expect(management.usage).toHaveBeenCalledTimes(2));
  expect(usage.latest()).toEqual(newer);
  expect(published.mock.calls.every(([value]) => value.strategy === newer.strategy)).toBe(true);
});

it('keeps reading live cache data while a provider refresh is in progress', async () => {
  const pending = deferred<typeof snapshot>();
  vi.mocked(management.refreshUsage).mockReturnValueOnce(pending.promise);
  vi.mocked(management.usage).mockResolvedValueOnce(snapshot);
  const refresh = usage.refresh();
  await usage.poll();
  expect(management.usage).toHaveBeenCalledOnce();
  expect(usage.latest()).toEqual(snapshot);
  pending.resolve(newer);
  await refresh;
  expect(usage.latest()).toEqual(newer);
});

it('publishes partial results and rejects without polluting the background poll error unless requested', async () => {
  const error = new UsageRefreshError(newer, ['HTTP 429']);
  const onError = vi.fn();
  usage.on('error', onError);
  vi.mocked(management.refreshUsage).mockRejectedValueOnce(error).mockRejectedValueOnce(error).mockResolvedValueOnce(snapshot);
  await expect(usage.refresh()).rejects.toBe(error);
  expect(usage.latest()).toEqual(newer);
  expect(usage.lastError).toBeNull();
  expect(onError).not.toHaveBeenCalled();
  await expect(usage.refresh(undefined, { reportError: true })).rejects.toBe(error);
  expect(usage.lastError).toContain('HTTP 429');
  expect(onError).toHaveBeenCalledWith(error.message);
  usage.off('error', onError);
  await usage.refresh();
  expect(usage.latest()).toEqual(snapshot);
  expect(usage.lastError).toBeNull();
});

it('orders quota mutations without blocking live cache reads', async () => {
  const account = { id: 'a', authIndex: 'a', provider: 'codex', windows: [] } as unknown as Credential;
  vi.mocked(management.refreshUsage).mockResolvedValueOnce({ ...snapshot, credentials: [account] });
  await usage.refresh();
  const pending = deferred<{ outcome: 'reset'; snapshot: typeof snapshot }>();
  vi.mocked(management.useResetCredit).mockReturnValueOnce(pending.promise);
  vi.mocked(management.startWindow).mockResolvedValueOnce(newer);
  vi.mocked(management.usage).mockResolvedValueOnce(newer);
  const reset = usage.useResetCredit('a');
  const start = usage.startWindow('a', 'model');
  await usage.poll();
  expect(management.startWindow).not.toHaveBeenCalled();
  expect(management.usage).toHaveBeenCalledOnce();
  pending.resolve({ outcome: 'reset', snapshot });
  expect(await reset).toBe('reset');
  await start;
  expect(usage.latest()).toEqual(newer);
});

it('refuses a Claude reset without a selected grant', async () => {
  const account = { id: 'claude-a', authIndex: 'idx', provider: 'claude', windows: [] } as unknown as Credential;
  vi.mocked(management.refreshUsage).mockResolvedValueOnce({ ...snapshot, credentials: [account] });
  await usage.refresh();
  await expect(usage.useResetCredit('idx')).rejects.toThrow('Choose a reset type first');
  await expect(usage.useResetCredit('idx', ' ')).rejects.toThrow('Choose a reset type first');
  expect(management.useResetCredit).not.toHaveBeenCalled();
});

it('logs every reset-credit spend with its outcome, including one whose follow-up refresh failed', async () => {
  const account = { id: 'codex-a', authIndex: 'idx', provider: 'codex', windows: [] } as unknown as Credential;
  const accountSnapshot = { ...snapshot, credentials: [account] };
  vi.mocked(management.refreshUsage).mockResolvedValueOnce(accountSnapshot);
  await usage.refresh();
  expect(resetCreditLog.observe).toHaveBeenCalledOnce();
  vi.mocked(management.useResetCredit).mockResolvedValueOnce({ outcome: 'reset', snapshot });
  await usage.useResetCredit('idx');
  expect(resetCreditLog.use).toHaveBeenLastCalledWith(expect.objectContaining(account), undefined, 'reset', null);
  vi.mocked(management.refreshUsage).mockResolvedValueOnce(accountSnapshot);
  await usage.refresh();
  vi.mocked(management.useResetCredit).mockRejectedValueOnce(new ManagementError('HTTP 400', 400));
  await expect(usage.useResetCredit('idx')).rejects.toThrow('HTTP 400');
  expect(resetCreditLog.use).toHaveBeenLastCalledWith(expect.objectContaining(account), undefined, null, 'HTTP 400');
  vi.mocked(management.useResetCredit).mockRejectedValueOnce(new UsageRefreshError(accountSnapshot, ['down'], 'Reset applied, but usage refresh failed.', 'reset'));
  await expect(usage.useResetCredit('idx', 'g1')).rejects.toThrow('Reset applied');
  expect(resetCreditLog.use).toHaveBeenLastCalledWith(expect.objectContaining(account), 'g1', 'reset', 'Reset applied, but usage refresh failed.');
});

it('locks an account whose applied reset was not re-read until a lookup dated after the spend', async () => {
  const withCredits = (checkedAt: string) => ({ ...snapshot, credentials: [{ id: 'codex-l', authIndex: 'lock', provider: 'codex', windows: [],
    resetCredits: { available: 2, applicable: 1, checkedAt, expiries: [] } } as unknown as Credential] });
  const before = withCredits(new Date(Date.now() - 60_000).toISOString());
  const flagged = () => usage.latest()?.credentials[0]?.resetCredits?.awaitingRefresh;
  vi.mocked(management.refreshUsage).mockResolvedValueOnce(before);
  await usage.refresh();
  vi.mocked(management.useResetCredit).mockRejectedValueOnce(new UsageRefreshError(before, ['down'], 'Reset applied, but usage refresh failed.', 'reset'));
  await expect(usage.useResetCredit('lock')).rejects.toThrow('Reset applied');
  expect(flagged()).toBe(true);
  await expect(usage.useResetCredit('lock')).rejects.toThrow('not re-read yet');
  expect(management.useResetCredit).toHaveBeenCalledOnce();
  vi.mocked(management.usage).mockResolvedValueOnce(before);
  await usage.poll();
  expect(flagged()).toBe(true);
  vi.mocked(management.usage).mockResolvedValueOnce({ ...before, credentials: [{ ...before.credentials[0]!, resetCredits: null }] });
  await usage.poll();
  await expect(usage.useResetCredit('lock')).rejects.toThrow('not re-read yet');
  vi.mocked(management.refreshUsage).mockResolvedValueOnce(withCredits(new Date(Date.now() + 1_000).toISOString()));
  await usage.refresh();
  expect(flagged()).toBeUndefined();
  vi.mocked(management.useResetCredit).mockResolvedValueOnce({ outcome: 'reset', snapshot: before });
  expect(await usage.useResetCredit('lock')).toBe('reset');
});

it.each([
  { failure: new DOMException('The operation was aborted due to timeout', 'TimeoutError'), locks: true },
  { failure: new TypeError('fetch failed'), locks: true },
  { failure: new ManagementError('consume failed', 502), locks: true },
  { failure: new Error('Unexpected reset outcome: undefined'), locks: true },
  { failure: new ManagementError('unknown account', 404), locks: false },
  { failure: new ManagementError('unavailable', 503), locks: true },
])('a second spend after "$failure.message" is refused: $locks', async ({ failure, locks }) => {
  const authIndex = `unknown-${failure.message}`;
  const at = (checkedAt: number) => ({ ...snapshot, credentials: [{ id: authIndex, authIndex, provider: 'codex', windows: [],
    resetCredits: { available: 2, applicable: 1, checkedAt: new Date(checkedAt).toISOString(), expiries: [] } } as unknown as Credential] });
  vi.mocked(management.refreshUsage).mockResolvedValueOnce(at(Date.now() - 60_000));
  await usage.refresh();
  vi.mocked(management.useResetCredit).mockRejectedValueOnce(failure).mockResolvedValue({ outcome: 'reset', snapshot });
  await expect(usage.useResetCredit(authIndex)).rejects.toBe(failure);
  expect(usage.latest()?.credentials[0]?.resetCredits?.awaitingRefresh ?? false).toBe(locks);
  if (locks) await expect(usage.useResetCredit(authIndex)).rejects.toThrow('not re-read yet');
  expect(management.useResetCredit).toHaveBeenCalledOnce();
  vi.mocked(management.refreshUsage).mockResolvedValueOnce(at(Date.now() + 1_000));
  await usage.refresh();
  expect(await usage.useResetCredit(authIndex)).toBe('reset');
});

it('does not lock an account when the spend reported nothing spent', async () => {
  const account = { id: 'codex-n', authIndex: 'none', provider: 'codex', windows: [],
    resetCredits: { available: 1, applicable: 0, checkedAt: new Date(Date.now() - 60_000).toISOString(), expiries: [] } } as unknown as Credential;
  const before = { ...snapshot, credentials: [account] };
  vi.mocked(management.refreshUsage).mockResolvedValueOnce(before);
  await usage.refresh();
  vi.mocked(management.useResetCredit).mockRejectedValueOnce(new UsageRefreshError(before, ['down'], 'Usage refresh failed.', 'nothing_to_reset'));
  await expect(usage.useResetCredit('none')).rejects.toThrow('Usage refresh failed');
  expect(usage.latest()?.credentials[0]?.resetCredits?.awaitingRefresh).toBeUndefined();
});

it('does not publish a stale read error after a successful refresh', async () => {
  let reject!: (reason: Error) => void;
  vi.mocked(management.usage).mockReturnValueOnce(new Promise((_, fail) => { reject = fail; })).mockResolvedValueOnce(newer);
  vi.mocked(management.refreshUsage).mockResolvedValueOnce(newer);
  const read = usage.poll();
  await usage.refresh();
  reject(new Error('old cache read failed'));
  await read;
  await vi.waitFor(() => expect(management.usage).toHaveBeenCalledTimes(2));
  expect(usage.lastError).toBeNull();
  expect(usage.latest()).toEqual(newer);
});

it('suppresses duplicate generic limitReset toast when an exhausted window resets early', async () => {
  vi.mocked(getSettings).mockReturnValue({ notifications: { limitHit: true, limitReset: true }, dashboard: { showEmails: true } } as ReturnType<typeof getSettings>);
  const resetAt = '2027-01-02T22:43:55Z';
  const t1 = '2026-12-28T21:16:30Z';
  const t2 = '2026-12-28T21:20:30Z';
  const credAt = (usedPercent: number) => ({
    id: 'ag-dup', authIndex: 'ag-dup', provider: 'antigravity', label: 'AG',
    windows: [{ key: 'ag_summary:gemini-weekly', label: 'Weekly', usedPercent, resetsAt: resetAt, scoped: false, status: 'allowed' }],
  }) as unknown as Credential;
  const firstSnap = { strategy: 'soonest-reset', fetchedAt: t1, credentials: [credAt(100)] };
  const secondSnap = { strategy: 'soonest-reset', fetchedAt: t2, credentials: [credAt(0)] };
  vi.mocked(history.all)
    .mockReturnValueOnce([{ at: t1, used: { 'ag-dup': { 'ag_summary:gemini-weekly': 100 } }, resets: { 'ag-dup': { 'ag_summary:gemini-weekly': Date.parse(resetAt) } } }])
    .mockReturnValueOnce([
      { at: t1, used: { 'ag-dup': { 'ag_summary:gemini-weekly': 100 } }, resets: { 'ag-dup': { 'ag_summary:gemini-weekly': Date.parse(resetAt) } } },
      { at: t2, used: { 'ag-dup': { 'ag_summary:gemini-weekly': 0 } }, resets: { 'ag-dup': { 'ag_summary:gemini-weekly': Date.parse(resetAt) } } },
    ]);
  vi.mocked(diffUsage)
    .mockReturnValueOnce([])
    .mockReturnValueOnce([{ kind: 'limitReset', credential: credAt(0), windowKey: 'ag_summary:gemini-weekly', windowLabel: 'Weekly', scoped: false }]);

  const notices: unknown[] = [];
  const onNotice = (n: unknown) => notices.push(n);
  usage.on('notice', onNotice);
  try {
    vi.mocked(management.usage).mockResolvedValueOnce(firstSnap).mockResolvedValueOnce(secondSnap);
    await usage.poll();
    await usage.poll();
  } finally {
    usage.off('notice', onNotice);
  }
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({ title: 'Antigravity reset early' });
});

it('immediately probes idle sibling accounts on the same provider when a new early reset is detected', async () => {
  vi.mocked(getSettings).mockReturnValue({ notifications: { limitHit: true, limitReset: true }, dashboard: { showEmails: true } } as ReturnType<typeof getSettings>);
  const resetAt = '2027-01-02T22:43:55Z';
  const t1 = '2026-12-28T21:16:30Z';
  const t2 = '2026-12-28T21:20:30Z';
  const claudeA = (usedPercent: number) => ({
    id: 'claude-probe-a', authIndex: 'auth-a', provider: 'claude', label: 'A', canRefresh: true, disabled: false, apiKey: null,
    windows: [{ key: 'seven_day', label: 'Weekly', usedPercent, resetsAt: resetAt, scoped: false, status: 'allowed' }],
  }) as unknown as Credential;
  const claudeB = {
    id: 'claude-probe-b', authIndex: 'auth-b', provider: 'claude', label: 'B', canRefresh: true, disabled: false, apiKey: null,
    windows: [{ key: 'seven_day', label: 'Weekly', usedPercent: 100, resetsAt: resetAt, scoped: false, status: 'rejected' }],
  } as unknown as Credential;
  const firstSnap = { strategy: 'soonest-reset', fetchedAt: t1, credentials: [claudeA(80), claudeB] };
  const secondSnap = { strategy: 'soonest-reset', fetchedAt: t2, credentials: [claudeA(0), claudeB] };
  vi.mocked(history.all)
    .mockReturnValueOnce([{ at: t1, used: { 'claude-probe-a': { seven_day: 80 }, 'claude-probe-b': { seven_day: 100 } }, resets: { 'claude-probe-a': { seven_day: Date.parse(resetAt) }, 'claude-probe-b': { seven_day: Date.parse(resetAt) } } }])
    .mockReturnValue([
      { at: t1, used: { 'claude-probe-a': { seven_day: 80 }, 'claude-probe-b': { seven_day: 100 } }, resets: { 'claude-probe-a': { seven_day: Date.parse(resetAt) }, 'claude-probe-b': { seven_day: Date.parse(resetAt) } } },
      { at: t2, used: { 'claude-probe-a': { seven_day: 0 }, 'claude-probe-b': { seven_day: 100 } }, resets: { 'claude-probe-a': { seven_day: Date.parse(resetAt) }, 'claude-probe-b': { seven_day: Date.parse(resetAt) } } },
    ]);
  vi.mocked(diffUsage).mockReturnValue([]);
  vi.mocked(management.usage).mockResolvedValueOnce(firstSnap).mockResolvedValueOnce(secondSnap);
  vi.mocked(management.refreshUsage).mockResolvedValue(secondSnap);

  await usage.poll();
  await usage.poll();
  await vi.waitFor(() => expect(management.refreshUsage).toHaveBeenCalledWith('auth-b'));
  expect(management.refreshUsage).toHaveBeenCalledTimes(1);
});
