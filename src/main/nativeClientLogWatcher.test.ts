import { mkdtemp, mkdir, writeFile, appendFile, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { expect, it, vi, type Mock } from 'vitest';
import { ClientLogWatcher } from './clientLogWatcher';
import { OS_FILE_EVENT_TIMEOUT_MS, osFileEventTestTimeout } from './osFileEvents.fixture';

/** Stream starts and stops also queue behind fseventsd (#615); one delivery covers them, so a stalled wait fails by name first. */
const STREAM_SETUP_DELIVERIES = 1;

type Wait = (name: string, fn: Mock, ...args: unknown[]) => Promise<void>;

/** Resolves on the first call with exactly these arguments (any call when none); fails naming the wait after one delivery limit. */
function nextCall(name: string, fn: Mock, ...args: unknown[]): Promise<void> {
  const matches = (call: unknown[]) => !args.length || isDeepStrictEqual(call, args);
  if (fn.mock.calls.some(matches)) return Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  return new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`No native event for "${name}" within ${OS_FILE_EVENT_TIMEOUT_MS} ms`)), OS_FILE_EVENT_TIMEOUT_MS);
    fn.mockImplementation((...call: unknown[]) => { if (matches(call)) resolve(); });
  }).finally(() => clearTimeout(timer));
}

/** Real-FSEvents test awaiting each named wait in order; its timeout counts those waits plus stream setup. */
function nativeIt(name: string, waits: readonly string[], body: (wait: Wait) => Promise<void>): void {
  it.skipIf(process.platform !== 'darwin')(name, async () => {
    const pending = [...waits];
    await body((wait, fn, ...args) => {
      expect(wait).toBe(pending.shift());
      return nextCall(wait, fn, ...args);
    });
    expect(pending).toEqual([]);
  }, osFileEventTestTimeout(waits.length + STREAM_SETUP_DELIVERIES));
}

nativeIt('receives real native appends, populated moves and root recreation', ['append', 'populated move', 'root removed', 'root recreated'], async (wait) => {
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
    await wait('append', dirty, file);
    const staged = path.join(base, 'staged');
    await mkdir(path.join(staged, 'nested'), { recursive: true });
    await writeFile(path.join(staged, 'nested', 'child.jsonl'), 'moved\n');
    await rename(staged, path.join(dir, 'incoming'));
    await wait('populated move', dirty, path.join(dir, 'incoming'));
    await rm(dir, { recursive: true });
    await wait('root removed', reconcile);
    await watcher.refresh(); reconcile.mockClear();
    await mkdir(dir);
    await wait('root recreated', reconcile);
  } finally { await watcher.close(); await rm(base, { recursive: true, force: true }); }
});

nativeIt('watches a symlinked root and reports paths under the configured root', ['append through link'], async (wait) => {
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
    await wait('append through link', dirty, path.join(dir, 'a.jsonl'));
  } finally { await watcher.close(); await rm(base, { recursive: true, force: true }); }
});
