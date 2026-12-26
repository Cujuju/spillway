import { beforeEach, expect, it, vi } from 'vitest';
import type { AppSettings } from '@shared/settings';
import type { FoundSpillway } from './webLan';

type Access = AppSettings['webAccess'];
type Report = (found: FoundSpillway[], problem: string | null) => void;

const mocks = vi.hoisted(() => ({
  settings: { webAccess: { enabled: false } },
  changed: undefined as undefined | ((next: unknown, prev: unknown) => void),
  setNearby: vi.fn(),
  openWebLan: vi.fn(async () => ({ port: 47332, pin: 'pin' })),
  runs: [] as { options: unknown; report: unknown; searchAgain: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }[],
}));

vi.mock('./settingsStore', () => ({
  ensureWebAccessToken: vi.fn(async () => 'token'), getSecrets: () => ({ webInstanceId: 'id' }), saveWebLink: vi.fn(),
  getSettings: () => mocks.settings, onSettingsChange: (listener: typeof mocks.changed) => { mocks.changed = listener; },
}));
vi.mock('./webServer', () => ({
  EVERY_INTERFACE: '0.0.0.0', webPort: () => 47331,
  createWebServer: () => ({ start: async () => ({ host: '0.0.0.0', port: 47331 }), close: async () => undefined, broadcast: () => undefined }),
}));
vi.mock('./webLan', () => ({
  openWebLan: mocks.openWebLan,
  runWebDiscovery: (options: unknown, report: unknown) => {
    const run = { options, report, searchAgain: vi.fn(), close: vi.fn(async () => undefined) };
    mocks.runs.push(run);
    return run;
  },
}));
vi.mock('./remoteService', () => ({ remoteSession: { setNearby: mocks.setNearby, setPairing: vi.fn() } }));
vi.mock('./window', () => ({ showMainWindow: vi.fn() }));
vi.mock('./rpcHandlers', () => ({ createRpcHandlers: () => ({}) }));
vi.mock('./runtime', () => ({ hostRuntime: () => ({ appPath: () => '' }) }));
vi.mock('./hourCycle', () => ({ systemHourCycle: () => 'h23' }));
vi.mock('./updater', () => ({ updates: {} }));
vi.mock('./mobilePairing', () => ({ desktopMachineName: () => 'desk' }));

const { webService } = await import('./webService');
const found: FoundSpillway = { id: 'spillway-0123456789abcdef', name: 'pc', port: 47332, hosts: ['192.168.1.5'] };

/** Changes settings as the settings store does, then waits for the service to follow. */
async function set(next: Partial<Access>): Promise<void> {
  const prev = mocks.settings;
  mocks.settings = { webAccess: { ...prev.webAccess, ...next } };
  mocks.changed!(mocks.settings, prev);
  await webService.handlers.webAccess().catch(() => undefined);
}

beforeEach(async () => {
  await webService.stop();
  mocks.settings = { webAccess: { enabled: false } };
  mocks.runs.length = 0;
  mocks.setNearby.mockClear();
  webService.start();
});

it('is found, and looks for others, only while linking is on', async () => {
  expect(mocks.runs).toEqual([]);
  await set({ enabled: true });
  expect(mocks.runs.map(({ options }) => options)).toEqual([{ browse: true, advertise: { port: 47332, pin: 'pin', name: 'desk' } }]);
  (mocks.runs[0]!.report as Report)([found], null);
  expect(mocks.setNearby).toHaveBeenLastCalledWith([found], null);
  webService.searchNearby();
  expect(mocks.runs[0]!.searchAgain).toHaveBeenCalledOnce();

  await set({ enabled: false });
  expect(mocks.runs[0]!.close).toHaveBeenCalledOnce();
  expect(mocks.setNearby).toHaveBeenLastCalledWith([], null);
  webService.searchNearby();
  expect(mocks.runs).toHaveLength(1);
  expect(mocks.runs[0]!.searchAgain).toHaveBeenCalledOnce();
});

it('still looks for others when the local network listener fails', async () => {
  mocks.openWebLan.mockRejectedValueOnce(new Error('in use'));
  await set({ enabled: true });
  expect(mocks.runs.map(({ options }) => options)).toEqual([{ browse: true, advertise: undefined }]);
});
