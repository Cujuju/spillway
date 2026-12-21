import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('still installs in the web UI after a request failed while the page loaded', async () => {
  vi.useFakeTimers();
  const installUpdate = vi.fn(async () => undefined);
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
  vi.stubGlobal('window', { api: { isWeb: true, installUpdate, remoteInstances: () => Promise.reject(new Error('Failed to fetch')) } });
  const { installAndRestart, restartStep, resumeUpdateRestart } = await import('./updateRestart');
  await resumeUpdateRestart().catch(() => undefined);
  await installAndRestart('1.0.0', '1.1.0');
  expect(installUpdate).toHaveBeenCalledOnce();
  expect(restartStep()).toEqual({ kind: 'installing', to: '1.1.0' });
});
