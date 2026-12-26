import { beforeEach, expect, it, vi } from 'vitest';
import { INVOKE } from '@shared/ipc';
import { normalizeSettings, type AppSettings } from '@shared/settings';

let settings: AppSettings = normalizeSettings({});
const handlers = new Map<string, (...args: unknown[]) => unknown>();
const restart = vi.fn<() => Promise<void>>();
const applyConfig = vi.fn<() => Promise<void>>();
let overlay = '';
const startUsage = vi.fn();
const archiveMocks = vi.hoisted(() => ({ call: vi.fn(), refresh: vi.fn(), clear: vi.fn() }));
/** The generation the preload puts before every invoke's arguments. */
const PAGE_GENERATION = 0;
vi.mock('electron', () => ({ ipcMain: {
  handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, (event, ...args) => handler(event, PAGE_GENERATION, ...args)),
  on: vi.fn(),
} }));
vi.mock('./remoteService', () => ({ remoteSession: { start: vi.fn(), generation: () => PAGE_GENERATION, route: () => undefined, nearbyRequest: () => ({}) } }));
vi.mock('./settingsStore', () => ({ getSettings: () => settings, setSettings: (next: AppSettings) => (settings = normalizeSettings(next)) }));
vi.mock('./proxySupervisor', async (original) => {
  const { proxy } = await original<typeof import('./proxySupervisor')>();
  return { proxy: Object.assign(proxy, { isRunning: () => true, restart, applyConfig }) };
});
const thinkingMocks = vi.hoisted(() => ({ latest: vi.fn(), credentialModels: vi.fn(), useResetCredit: vi.fn() }));
vi.mock('./usagePoller', () => ({ usage: { start: startUsage, latest: thinkingMocks.latest, useResetCredit: thinkingMocks.useResetCredit } }));
vi.mock('./activityService', () => ({ activityLog: { call: archiveMocks.call, on: vi.fn() } }));
vi.mock('./archiveSync', () => ({ archiveSync: { refresh: archiveMocks.refresh, clear: archiveMocks.clear } }));
vi.mock('./diagnosticService', () => ({ diagnosticExporter: {} }));
vi.mock('./evalService', () => ({ evalReplay: {}, forgetEvalExport: vi.fn(), invalidateEval: vi.fn(), importEvalFile: vi.fn(), prepareEvalExport: vi.fn(), prepareEvalReplay: vi.fn(), prepareEvalExportSave: vi.fn(), withEvalDeletion: (fn: () => Promise<unknown>) => fn() }));
vi.mock('./upstreamModels', () => ({}));
vi.mock('./clientSetup', () => ({}));
vi.mock('./codexProcesses', () => ({}));
vi.mock('./clientDriftService', () => ({}));
vi.mock('./managedPolicy', () => ({}));
vi.mock('./credentialFiles', () => ({}));
vi.mock('./historyStore', () => ({}));
vi.mock('./managementClient', () => ({ management: { credentialModels: thinkingMocks.credentialModels } }));
vi.mock('./paths', () => ({}));
vi.mock('./proxyLaunch', () => ({
  ensureUserConfigFile: vi.fn(), readUserConfig: () => overlay, writeUserConfig: (text: string) => { overlay = text; },
}));
vi.mock('./proxyIdentity', () => ({}));
vi.mock('./quit', () => ({}));
vi.mock('./tray', () => ({}));
vi.mock('./updater', () => ({}));
vi.mock('./windowStarter', () => ({}));
vi.mock('./window', () => ({ noticeOverlayEnvironment: { platform: 'linux' }, noticeOverlaySupported: false, mainWindow: () => null }));
const { registerIpc } = await import('./ipc');

beforeEach(() => {
  settings = normalizeSettings({});
  handlers.clear();
  restart.mockReset();
  applyConfig.mockReset().mockResolvedValue(undefined);
  overlay = '';
  startUsage.mockClear();
  archiveMocks.call.mockReset(); archiveMocks.refresh.mockReset();
  archiveMocks.clear.mockReset(); archiveMocks.clear.mockImplementation(() => archiveMocks.call('archiveClear'));
  registerIpc();
});

it('maps reset credentials to auth indexes and forwards the exact grant ID', async () => {
  thinkingMocks.latest.mockReturnValue({ credentials: [{ id: 'claude', authIndex: 'claude-index', provider: 'claude' },
    { id: 'codex', authIndex: 'codex-index', provider: 'codex' }] });
  thinkingMocks.useResetCredit.mockReset().mockResolvedValue('reset');
  const redeem = handlers.get(INVOKE.useResetCredit)!;
  expect(() => redeem(null, 'unknown')).toThrow('Account not found');
  expect(thinkingMocks.useResetCredit).not.toHaveBeenCalled();
  await redeem(null, 'claude');
  expect(thinkingMocks.useResetCredit).toHaveBeenLastCalledWith('claude-index', undefined);
  await expect(redeem(null, 'claude', 'fable-grant')).resolves.toBe('reset');
  expect(thinkingMocks.useResetCredit).toHaveBeenLastCalledWith('claude-index', 'fable-grant');
  await redeem(null, 'codex');
  expect(thinkingMocks.useResetCredit).toHaveBeenLastCalledWith('codex-index', undefined);
});

it('deleting archive preserves retention/budget and disables capture before clearing data', async () => {
  const policy = { captureBodies: true, retentionDays: 33, maxBytes: 9 * 1024 * 1024 };
  archiveMocks.call.mockResolvedValue({ policy });
  await handlers.get(INVOKE.archiveClear)!(null);
  expect(archiveMocks.call.mock.calls).toEqual([['archiveStatus'], ['archivePolicy', { ...policy, captureBodies: false }], ['archiveClear']]);
  expect(archiveMocks.clear).toHaveBeenCalledOnce();
});

it('returns current settings after a restart instead of overwriting a later save with the old reply', async () => {
  let release!: () => void;
  restart.mockReturnValue(new Promise((resolve) => { release = resolve; }));
  const save = (next: AppSettings) => handlers.get(INVOKE.setSettings)!(null, next) as Promise<AppSettings>;
  const first = save({ ...settings, proxy: { ...settings.proxy, port: 9000 } });
  expect(restart).toHaveBeenCalledOnce();
  const latest = await save({ ...settings, general: { ...settings.general, theme: 'nord' } });
  release();
  expect(await first).toEqual(latest);
  expect((await first).general.theme).toBe('nord');
  expect(settings.proxy.port).toBe(9000);
});

it('saves unrelated settings independently of a failed proxy config apply', async () => {
  const save = handlers.get(INVOKE.setSettings)!;
  const failure = Promise.reject(new Error('config write failed'));
  void failure.catch(() => {});
  applyConfig.mockReturnValueOnce(failure);
  const next = {
    ...settings,
    dashboard: { ...settings.dashboard, refreshIntervalSeconds: settings.dashboard.refreshIntervalSeconds + 1 },
    proxy: { ...settings.proxy, requestLog: !settings.proxy.requestLog },
  };
  await expect(save(null, next)).rejects.toThrow('config write failed');
  expect(settings).toEqual(next);
  expect(startUsage).toHaveBeenCalledOnce();

  const themeEdit = { ...next, general: { ...next.general, theme: 'nord' } };
  applyConfig.mockRejectedValueOnce(new Error('config is still locked'));
  await expect(save(null, themeEdit)).resolves.toEqual(themeEdit);
  await expect(save(null, themeEdit)).resolves.toEqual(themeEdit);
  expect(applyConfig).toHaveBeenCalledOnce();
  await expect(save(null, { ...themeEdit, proxy: { ...themeEdit.proxy, requestLog: !themeEdit.proxy.requestLog } }))
    .rejects.toThrow('config is still locked');
});

it('returns the current provider groups after a concurrent overlay edit', async () => {
  overlay = 'api-keys:\n  openai-compatibility:\n    - name: first\n    - name: second\n';
  let resume!: () => void;
  applyConfig.mockReturnValueOnce(new Promise((resolve) => { resume = resolve; }));
  const deleted = handlers.get(INVOKE.deleteApiProvider)!(null, 'openai-compatibility', 'first');
  expect(overlay).toContain('second');
  overlay = '';
  resume();
  await expect(deleted).resolves.toEqual([]);
});


it.each([false, true])('returns thinking with failed model lists omitted (all fail: %s)', async (allFail) => {
  thinkingMocks.latest.mockReturnValue({ credentials: [{ name: 'bad', provider: 'codex' }, { name: 'good', provider: 'claude' }] });
  const failure = new Error('proxy unavailable');
  thinkingMocks.credentialModels.mockImplementation(async (name) => {
    if (name === 'bad' || allFail) throw failure;
    return [{ id: 'claude-sonnet-5-5', created: 123 }];
  });
  const result = { settings: [], untracked: { requests: 0, costUsd: 0 } };
  archiveMocks.call.mockResolvedValue(result);
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const query = { from: 0, to: 1, scope: { accounts: null, clients: null } };
  try {
    expect(await handlers.get(INVOKE.activityThinking)!(null, query)).toEqual(result);
    expect(archiveMocks.call).toHaveBeenCalledWith('thinking', query,
      allFail ? [] : [{ id: 'claude-sonnet-5-5', created: 123, provider: 'claude' }]);
    expect(error).toHaveBeenCalledTimes(allFail ? 2 : 1);
    expect(error).toHaveBeenCalledWith('Thinking credential models failed', 'bad', failure);
  } finally { error.mockRestore(); }
});
