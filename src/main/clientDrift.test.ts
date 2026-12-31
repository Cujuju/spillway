import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ClientSetupState } from '@shared/types';

const { POLL_MS } = vi.hoisted(() => ({ POLL_MS: 250 }));
vi.mock('./configFileWatch', async (original) => {
  const actual = await original<typeof import('./configFileWatch')>();
  return { ...actual, watchConfigFile: vi.fn((file: string, onChange: () => void) => actual.watchConfigFile(file, onChange, POLL_MS)) };
});
vi.mock('./settingsStore', () => ({ writeFileAtomic: (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
} }));
const { ClientDrift } = await import('./clientDrift');
const { watchConfigFile } = await import('./configFileWatch');
/** Real stat polling, kept well above the poll: a loaded runner can delay one. */
const POLLED = { timeout: 5_000 };
/** watchFile takes its first stat asynchronously; a change before it lands in the baseline. */
/** The baseline and up to two polled waits. */
const POLLING_TEST_MS = 11_000;
const baseline = () => new Promise((resolve) => setTimeout(resolve, POLL_MS));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-drift-'));
  dirs.push(dir);
  const intentFile = path.join(dir, 'intent.json');
  let state: ClientSetupState = 'applied';
  let mode: 'warn' | 'reapply' = 'warn';
  let key = 'key1';
  const warn = vi.fn();
  const changed = vi.fn();
  const apply = vi.fn(() => { state = 'applied'; });
  const options = { intentFile, targets: [{ id: 'claude', file: path.join(dir, 'settings.json'), state: () => state, apply }],
    warn, changed, mode: () => mode, targetKey: () => key };
  const monitor = new ClientDrift(options);
  return { monitor, options, warn, changed, apply, intentFile,
    state: (next: ClientSetupState) => { state = next; },
    mode: (next: typeof mode) => { mode = next; }, key: (next: string) => { key = next; } };
}

it('persists Apply intent, detects closed-app drift at startup, and clears intent on Undo', () => {
  const f = fixture();
  f.monitor.setIntent('claude', true);
  expect(JSON.parse(readFileSync(f.intentFile, 'utf8'))).toEqual(['claude']);
  f.state('not-applied');
  const restarted = new ClientDrift(f.options);
  expect(restarted.monitored('claude')).toBe(true);
  restarted.check();
  restarted.check();
  expect(f.warn).toHaveBeenCalledTimes(1);
  f.mode('reapply');
  restarted.setIntent('claude', false);
  expect(restarted.monitored('claude')).toBe(false);
  restarted.check();
  expect(f.warn).toHaveBeenCalledTimes(1);
  expect(f.apply).not.toHaveBeenCalled();
});

it('warns on drift transitions and endpoint/key changes, broadcasts state changes', () => {
  const f = fixture();
  f.monitor.setIntent('claude', true);
  f.state('out-of-date');
  f.monitor.check();
  f.monitor.check();
  f.key('key2');
  f.monitor.check();
  expect(f.warn).toHaveBeenCalledTimes(2);
  expect(f.changed).toHaveBeenCalledTimes(2);
  f.state('applied');
  f.monitor.check();
  f.state('out-of-date');
  f.monitor.check();
  expect(f.warn).toHaveBeenCalledTimes(3);
});

it('repairs once and suppresses watch echoes; failed repairs warn once', () => {
  const f = fixture();
  f.monitor.setIntent('claude', true);
  f.mode('reapply');
  f.state('out-of-date');
  f.monitor.check();
  f.monitor.check();
  expect(f.apply).toHaveBeenCalledTimes(1);
  expect(f.warn).not.toHaveBeenCalled();
  f.apply.mockImplementation(() => { throw new Error('denied'); });
  f.state('not-applied');
  f.monitor.check();
  f.monitor.check();
  expect(f.apply).toHaveBeenCalledTimes(2);
  expect(f.warn).toHaveBeenCalledTimes(1);
});

it('warns for managed policy in reapply mode without attempting elevation', () => {
  const f = fixture();
  const monitor = new ClientDrift({ ...f.options, targets: [{ id: 'policy', file: f.intentFile, state: () => 'not-applied' }] });
  f.mode('reapply');
  monitor.setIntent('policy', true);
  monitor.check();
  expect(f.warn).toHaveBeenCalledTimes(1);
  expect(f.apply).not.toHaveBeenCalled();
});

it('debounces repeated file changes into one check', () => {
  const f = fixture();
  vi.useFakeTimers();
  f.monitor.start();
  const onChange = vi.mocked(watchConfigFile).mock.calls.at(-1)![1];
  const check = vi.spyOn(f.monitor, 'check');
  try {
    onChange();
    vi.advanceTimersByTime(100);
    onChange();
    vi.advanceTimersByTime(50);
    expect(check).toHaveBeenCalledTimes(1);
    onChange();
    vi.advanceTimersByTime(150);
    expect(check).toHaveBeenCalledTimes(2);
  } finally { f.monitor.stop(); vi.useRealTimers(); }
});

it('checks file changes after a restart that interrupted a pending check', () => {
  const f = fixture();
  vi.useFakeTimers();
  f.monitor.start();
  const check = vi.spyOn(f.monitor, 'check');
  try {
    vi.mocked(watchConfigFile).mock.calls.at(-1)![1]();
    f.monitor.stop();
    f.monitor.start();
    check.mockClear();
    vi.mocked(watchConfigFile).mock.calls.at(-1)![1]();
    vi.runAllTimers();
    expect(check).toHaveBeenCalledOnce();
  } finally { f.monitor.stop(); vi.useRealTimers(); }
});

it('watches each target file once, across restarts and checks, until stopped', () => {
  const { monitor, options } = fixture();
  const watched = vi.mocked(watchConfigFile).mockClear();
  monitor.start();
  monitor.start();
  monitor.check();
  expect(watched).toHaveBeenCalledExactlyOnceWith(options.targets[0]!.file, expect.any(Function));
  monitor.stop();
  monitor.start();
  expect(watched).toHaveBeenCalledTimes(2);
  monitor.stop();
});

function existenceTarget(file: string) {
  return { id: 'claude', file, state: (): ClientSetupState => existsSync(file) ? readFileSync(file, 'utf8') === 'applied' ? 'applied' : 'out-of-date' : 'not-applied' };
}

it('notices a config created under directories that did not exist', async () => {
  const f = fixture();
  const file = path.join(path.dirname(f.intentFile), 'missing', 'nested', 'settings.json');
  const monitor = new ClientDrift({ ...f.options, targets: [existenceTarget(file)] });
  monitor.setIntent('claude', true);
  monitor.start();
  try {
    await baseline();
    expect(f.warn).toHaveBeenCalledTimes(1);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'drift');
    await vi.waitFor(() => expect(f.warn).toHaveBeenCalledTimes(2), POLLED);
  } finally { monitor.stop(); }
}, POLLING_TEST_MS);

it('follows a config symlink retargeted to another directory', async () => {
  const f = fixture();
  const dir = path.dirname(f.intentFile);
  const link = path.join(dir, 'config');
  const original = mkdtempSync(path.join(dir, 'original-'));
  const replacement = mkdtempSync(path.join(dir, 'replacement-'));
  writeFileSync(path.join(original, 'settings.json'), 'applied');
  writeFileSync(path.join(replacement, 'settings.json'), 'drift');
  symlinkSync(original, link, 'junction');
  const monitor = new ClientDrift({ ...f.options, targets: [existenceTarget(path.join(link, 'settings.json'))] });
  monitor.setIntent('claude', true);
  monitor.start();
  try {
    await baseline();
    rmSync(link);
    symlinkSync(replacement, link, 'junction');
    await vi.waitFor(() => expect(f.warn).toHaveBeenCalledWith('claude'), POLLED);
  } finally { monitor.stop(); }
}, POLLING_TEST_MS);

it('notices a config replaced atomically and then deleted', async () => {
  const f = fixture();
  const file = f.options.targets[0]!.file;
  writeFileSync(file, 'applied');
  const monitor = new ClientDrift({ ...f.options, targets: [existenceTarget(file)] });
  monitor.setIntent('claude', true);
  monitor.start();
  try {
    await baseline();
    writeFileSync(`${file}.new`, 'drift');
    renameSync(`${file}.new`, file);
    await vi.waitFor(() => expect(f.warn).toHaveBeenCalledTimes(1), POLLED);
    rmSync(file);
    await vi.waitFor(() => expect(f.warn).toHaveBeenCalledTimes(2), POLLED);
  } finally { monitor.stop(); }
}, POLLING_TEST_MS);

it('retries automatic repair when malformed Codex text becomes valid but unapplied', async () => {
  const { applyClient, clientStatus } = await import('./clientSetup');
  const f = fixture();
  const file = f.options.targets[0]!.file;
  const target = { endpoint: 'http://localhost:8317', key: '' };
  const status = () => clientStatus('codex', file, target);
  const apply = vi.fn(() => applyClient('codex', file, target));
  const monitor = new ClientDrift({ ...f.options, targets: [{ id: 'codex', file, status, state: () => status().state, apply }] });
  f.mode('reapply');
  writeFileSync(file, '# >>> spillway\n');
  monitor.setIntent('codex', true);
  monitor.check();
  expect(apply).toHaveBeenCalledTimes(1);
  writeFileSync(file, 'model = "new"\n');
  monitor.check();
  expect(status().state).toBe('applied');
  expect(apply).toHaveBeenCalledTimes(2);
});
