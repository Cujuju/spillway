import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';
import type { UpdateStatus } from '@shared/types';

const raw = vi.hoisted(() => ({ status: { state: 'idle' } as unknown, quitAndInstall: vi.fn(), installOnQuit: vi.fn(), events: null as unknown as EventEmitter }));
const settings = vi.hoisted(() => ({ updates: { channel: 'stable', autoInstall: 'restart' } }));

vi.mock('electron', () => ({ app: { getVersion: () => '1.0.0' }, net: {} }));
vi.mock('@cujuju/electron-updates', () => ({
  createUpdater: () => ({
    on: (event: string, cb: () => void) => raw.events.on(event, cb),
    off: (event: string, cb: () => void) => raw.events.off(event, cb),
    status: () => raw.status,
    quitAndInstall: raw.quitAndInstall,
    installOnQuit: raw.installOnQuit,
  }),
}));
vi.mock('./paths', () => ({ appPaths: {} }));
vi.mock('./quit', () => ({ armProxyHandoff: vi.fn() }));
vi.mock('./settingsStore', () => ({ getSettings: () => settings }));

const READY = { state: 'ready', version: '1.1.0', nightly: false } as const;
const INSTALLING = { state: 'installing', from: '1.0.0', version: '1.1.0', nightly: false } as const;

async function start() {
  const { updates } = await import('./updater');
  const seen: UpdateStatus[] = [];
  updates.on('status', (s) => seen.push(s));
  const send = (status: UpdateStatus) => { raw.status = status; raw.events.emit('status', status); };
  return { updates, seen, send };
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubGlobal('__UPDATE_PUBLIC_KEY__', '');
  raw.events = new EventEmitter();
  raw.status = { state: 'idle' };
});

it.each(['quitAndInstall', 'installOnQuit'] as const)('reports an install before %s quits the app', async (method) => {
  const { updates, seen, send } = await start();
  send(READY);
  raw[method].mockImplementation(() => { expect(seen).toEqual([READY, INSTALLING]); });
  updates[method](true);
  expect(raw[method]).toHaveBeenCalledOnce();
  expect(updates.status()).toEqual(INSTALLING);
  send({ state: 'error', message: 'no' });
  expect(updates.status()).toEqual({ state: 'error', message: 'no' });
});

it('reports no install when nothing is ready, or when Spillway stays closed after it', async () => {
  const { updates, seen, send } = await start();
  updates.quitAndInstall();
  expect(raw.quitAndInstall).not.toHaveBeenCalled();
  send(READY);
  updates.installOnQuit(false);
  expect(raw.installOnQuit).toHaveBeenCalledWith(false);
  expect(seen).toEqual([READY]);
  expect(updates.status()).toEqual(READY);
});
