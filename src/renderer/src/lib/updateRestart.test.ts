import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('still installs in the web UI after a request failed while the page loaded', async () => {
  vi.useFakeTimers();
  const installUpdate = vi.fn(async () => undefined);
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
  vi.stubGlobal('window', { api: { isWeb: true, installUpdate, remoteInstances: () => Promise.reject(new Error('Failed to fetch')) } });
  const { installAndRestart, restartStep, watchUpdateRestart } = await import('./updateRestart');
  await watchUpdateRestart().catch(() => undefined);
  await installAndRestart('1.0.0', '1.1.0');
  expect(installUpdate).toHaveBeenCalledOnce();
  expect(restartStep()).toEqual({ kind: 'installing', to: '1.1.0' });
});

it('follows an install already running when the page opens', async () => {
  vi.useFakeTimers();
  vi.resetModules();
  const installUpdate = vi.fn();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
  vi.stubGlobal('window', { api: {
    isWeb: true, installUpdate, onUpdateStatus: () => () => undefined,
    updateStatus: async () => ({ state: 'installing', from: '1.0.0', version: '1.1.0', nightly: false }),
  } });
  const { ownRestartPending, restartStep, watchUpdateRestart } = await import('./updateRestart');
  await watchUpdateRestart();
  expect(restartStep()).toEqual({ kind: 'installing', to: '1.1.0' });
  expect(ownRestartPending()).toBe(true);
  expect(installUpdate).not.toHaveBeenCalled();
});
