import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeSettings } from '@shared/settings';
import type { UpdateStatus } from '@shared/types';
import { startUpdateInstaller } from './updateInstaller';
import { nextInstallAt } from './updateSchedule';

const mocks = vi.hoisted(() => ({
  quitting: false,
  autoInstall: 'now',
  status: { state: 'idle' } as UpdateStatus,
  events: null as EventEmitter | null,
  quitAndInstall: vi.fn(),
}));
vi.mock('electron', () => ({ powerMonitor: { on: vi.fn() } }));
vi.mock('./window', () => ({ isQuitting: () => mocks.quitting }));
vi.mock('./settingsStore', () => ({
  getSettings: () => normalizeSettings({ updates: { autoInstall: mocks.autoInstall, installMinute: 3 * 60 } }),
  onSettingsChange: vi.fn(),
}));
vi.mock('./updater', () => ({
  updates: {
    on: (event: string, listener: () => void) => mocks.events!.on(event, listener),
    status: () => mocks.status,
    quitAndInstall: mocks.quitAndInstall,
  },
}));

describe('startUpdateInstaller', () => {
  const becomeReady = () => {
    mocks.status = { state: 'ready', version: '2.0.0', nightly: false };
    mocks.events!.emit('status', mocks.status);
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 10, 6, 2, 59) });
    mocks.quitting = false;
    mocks.status = { state: 'downloading', version: '2.0.0', nightly: false, percent: 50 };
    mocks.events = new EventEmitter();
    mocks.quitAndInstall.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    { quitting: false, installs: 1 },
    { quitting: true, installs: 0 },
  ])('installs an update that becomes ready $installs times when quitting is $quitting', ({ quitting, installs }) => {
    mocks.autoInstall = 'now';
    startUpdateInstaller();
    mocks.quitting = quitting;
    becomeReady();
    expect(mocks.quitAndInstall).toHaveBeenCalledTimes(installs);
  });

  it.each([
    { quitting: false, installs: 1 },
    { quitting: true, installs: 0 },
  ])('runs a scheduled install $installs times when quitting is $quitting', ({ quitting, installs }) => {
    mocks.autoInstall = 'scheduled';
    startUpdateInstaller();
    becomeReady();
    mocks.quitting = quitting;
    vi.advanceTimersByTime(60_000);
    expect(mocks.quitAndInstall).toHaveBeenCalledTimes(installs);
  });
});

describe('nextInstallAt', () => {
  const minute = 3 * 60;

  it('uses today when the minute is ahead', () => {
    expect(nextInstallAt(minute, new Date(2026, 10, 6, 2, 59))).toBe(new Date(2026, 10, 6, 3).getTime());
  });

  it('uses tomorrow when the minute has passed', () => {
    expect(nextInstallAt(minute, new Date(2026, 10, 6, 3, 1))).toBe(new Date(2026, 10, 7, 3).getTime());
  });

  it('uses tomorrow at exactly the minute', () => {
    expect(nextInstallAt(minute, new Date(2026, 10, 6, 3))).toBe(new Date(2026, 10, 7, 3).getTime());
  });
});
