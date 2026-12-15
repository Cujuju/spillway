import { mkdtemp, mkdir, writeFile, appendFile, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterAll, expect, it, vi, type Mock } from 'vitest';
import { ClientLogWatcher } from './clientLogWatcher';
import { configureFseventsHost, stopNativeClientLogHost } from './nativeClientLogWatcher';
import { osFileEventTestTimeout } from './osFileEvents.fixture';

configureFseventsHost(path.join(import.meta.dirname, 'fseventsHost.ts'));
afterAll(stopNativeClientLogHost);

/** Resolves on the first call with exactly these arguments (any call when none): waits on the event, not a poll. */
function nextCall(fn: Mock, ...args: unknown[]): Promise<void> {
  const matches = (call: unknown[]) => !args.length || isDeepStrictEqual(call, args);
  if (fn.mock.calls.some(matches)) return Promise.resolve();
  return new Promise((resolve) => fn.mockImplementation((...call: unknown[]) => { if (matches(call)) resolve(); }));
}

it.skipIf(process.platform !== 'darwin')('receives real native appends, populated moves and root recreation', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'spillway-native-'));
  const dir = path.join(base, 'projects');
  const file = path.join(dir, 'existing.jsonl');
  const dirty = vi.fn();
  const reconcile = vi.fn();
  const watcher = new ClientLogWatcher(dir, dirty, reconcile);
  try {
    await mkdir(dir); await writeFile(file, 'first\n');
    await watcher.refresh();
    expect(watcher.fallback).toBe(false);
    expect(watcher.needsPeriodicReconcile).toBe(false);
    await appendFile(file, 'append\n');
    await nextCall(dirty, file);
    const staged = path.join(base, 'staged');
    await mkdir(path.join(staged, 'nested'), { recursive: true });
    await writeFile(path.join(staged, 'nested', 'child.jsonl'), 'moved\n');
    await rename(staged, path.join(dir, 'incoming'));
    await nextCall(dirty, path.join(dir, 'incoming'));
    await rm(dir, { recursive: true });
    await nextCall(reconcile);
    await watcher.refresh(); reconcile.mockClear();
    await mkdir(dir);
    await nextCall(reconcile);
  } finally { await watcher.close(); await rm(base, { recursive: true, force: true }); }
}, osFileEventTestTimeout(4));

it.skipIf(process.platform !== 'darwin')('watches a symlinked root and reports paths under the configured root', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'spillway-native-link-'));
  const parent = path.join(base, 'client');
  const target = path.join(base, 'logs');
  const dir = path.join(parent, 'projects');
  const dirty = vi.fn();
  const watcher = new ClientLogWatcher(dir, dirty, vi.fn());
  try {
    await mkdir(parent); await mkdir(target); await symlink(target, dir);
    await writeFile(path.join(target, 'a.jsonl'), 'initial\n');
    await watcher.refresh();
    expect(watcher.fallback).toBe(false);
    await appendFile(path.join(target, 'a.jsonl'), 'append\n');
    await nextCall(dirty, path.join(dir, 'a.jsonl'));
  } finally { await watcher.close(); await rm(base, { recursive: true, force: true }); }
}, osFileEventTestTimeout(1));
