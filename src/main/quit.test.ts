import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeSettings, type AppSettings } from '@shared/settings';

const quit = vi.fn();
const relaunch = vi.fn();
let settings: AppSettings;
let quitting = false;
let tempDir = '';
let devControlFile = '';

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    commandLine: { hasSwitch: (name: string) => name === 'user-data-dir' },
    quit,
    relaunch,
    focus: vi.fn(),
  },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
}));
vi.mock('./paths', () => ({
  appPaths: { get devControlFile() { return devControlFile; } },
}));
vi.mock('./window', () => ({ isQuitting: () => quitting }));
vi.mock('./quitReason', () => ({ takeQuitReason: () => 'quit' }));
vi.mock('./settingsStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./settingsStore')>()),
  getSettings: () => settings,
}));

const { armProxyHandoff, consumeProxyHandoffIntent, disarmProxyHandoff, requestQuit } = await import('./quit');
const { startDevControl, stopDevControl } = await import('./devControl');

beforeEach(() => {
  vi.clearAllMocks();
  disarmProxyHandoff();
  quitting = false;
  settings = normalizeSettings({ general: { confirmQuit: false } });
  tempDir = mkdtempSync(path.join(tmpdir(), 'spillway-quit-test-'));
  devControlFile = path.join(tempDir, 'dev-control.json');
});

afterEach(() => {
  stopDevControl();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe('quit handoff intent and devControl auth', () => {
  it('arms handoff on relaunch, disarms on plain quit or storage move', async () => {
    await requestQuit({ relaunch: true });
    expect(quit).toHaveBeenCalledOnce();
    expect(consumeProxyHandoffIntent()).toBe(true);
    expect(consumeProxyHandoffIntent()).toBe(false);

    // Plain Quit disarms any previously armed handoff.
    armProxyHandoff();
    await requestQuit({ relaunch: false });
    expect(consumeProxyHandoffIntent()).toBe(false);

    // Storage move explicitly disables handoff even with relaunch: true.
    await requestQuit({ relaunch: true, confirmed: true, handoffProxy: false });
    expect(consumeProxyHandoffIntent()).toBe(false);
  });

  it('ignores a Quit or Restart once shutdown has begun', async () => {
    settings = normalizeSettings({ general: { confirmQuit: true } });
    const { dialog } = await import('electron');
    quitting = true;
    await requestQuit({ relaunch: true });
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    expect(relaunch).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
    expect(consumeProxyHandoffIntent()).toBe(false);
  });

  it('rejects unauthenticated devControl requests with 401 and arms handoff on valid Bearer token', async () => {
    await startDevControl();
    const { url, token } = JSON.parse(readFileSync(devControlFile, 'utf8')) as { url: string; token: string };

    expect((await fetch(`${url}/handoff-quit`, { method: 'POST' })).status).toBe(401);
    expect((await fetch(`${url}/handoff-quit`, { method: 'POST', headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    expect(quit).not.toHaveBeenCalled();

    const ok = await fetch(`${url}/handoff-quit`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    expect(ok.status).toBe(204);
    expect(quit).toHaveBeenCalledOnce();
    expect(consumeProxyHandoffIntent()).toBe(true);
  });
});
