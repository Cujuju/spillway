import { beforeEach, expect, it, vi } from 'vitest';
import type { AppSettings } from '@shared/settings';
import type { FoundSpillway } from './webLan';

type Access = AppSettings['webAccess'];
type Report = (found: FoundSpillway[], problem: string | null) => void;

const mocks = vi.hoisted(() => ({
  settings: { webAccess: { enabled: false, lan: false, discover: false } },
  changed: undefined as undefined | ((next: unknown, prev: unknown) => void),
  setNearby: vi.fn(),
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
  openWebLan: async () => ({ port: 47332, pin: 'pin' }),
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
  mocks.settings = { webAccess: { enabled: false, lan: false, discover: false } };
  mocks.runs.length = 0;
  mocks.setNearby.mockClear();
  webService.start();
});

it('looks for others only while discovery is on', async () => {
  await set({ lan: true });
  expect(mocks.runs).toEqual([]);
  await set({ discover: true });
  expect(mocks.runs.map(({ options }) => options)).toEqual([{ browse: true, advertise: undefined }]);
  (mocks.runs[0]!.report as Report)([found], null);
  expect(mocks.setNearby).toHaveBeenLastCalledWith([found], null);
  webService.searchNearby();
  expect(mocks.runs[0]!.searchAgain).toHaveBeenCalledOnce();

  await set({ discover: false });
  expect(mocks.runs[0]!.close).toHaveBeenCalledOnce();
  expect(mocks.setNearby).toHaveBeenLastCalledWith([], null);
  webService.searchNearby();
  expect(mocks.runs).toHaveLength(1);
  expect(mocks.runs[0]!.searchAgain).toHaveBeenCalledOnce();
});

it('lets others find this computer only while they can reach it over the local network', async () => {
  await set({ discover: true, enabled: true });
  await set({ lan: true });
  await set({ enabled: false });
  await webService.stop();
  expect(mocks.runs.map(({ options }) => options)).toEqual([
    { browse: true, advertise: undefined },
    { browse: true, advertise: { port: 47332, pin: 'pin', name: 'desk' } },
    { browse: true, advertise: undefined },
  ]);
  for (const run of mocks.runs) expect(run.close).toHaveBeenCalledOnce();
});
