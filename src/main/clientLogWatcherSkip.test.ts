import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isClientLogFile, shouldSkipClientLogPath } from './clientLogPaths';
import { ClientLogWatcher } from './clientLogWatcher';

vi.mock('./nativeClientLogWatcher', () => ({ loadNativeClientLogEvents: () => null }));

/** Node's recursive Linux watcher calls this module's `watch` once per folder; those calls are faked, so no inotify watch is used. */
const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
type Listener = (event: string, name: string) => void;
const folders = new Map<string, Listener>();
let dir: string;
let watcher: ClientLogWatcher | undefined;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'spillway-watch-skip-'));
  const real = fs.watch;
  vi.spyOn(fs, 'watch').mockImplementation(((folder: string, options: { recursive?: boolean } | Listener, listener: Listener) => {
    if (typeof options !== 'function' && options.recursive) return real(folder, options, listener as never);
    folders.set(folder, listener);
    return Object.assign(new EventEmitter(), { close: () => folders.delete(folder) });
  }) as never);
  syncBuiltinESMExports();
});
afterEach(async () => { await watcher?.close(); vi.restoreAllMocks(); syncBuiltinESMExports(); folders.clear(); rmSync(dir, { recursive: true, force: true }); });

it.runIf(process.platform === 'linux')('watches no Antigravity scratch folder, and still reports a log beside one', async () => {
  const brain = path.join(dir, 'brain');
  const logs = path.join(brain, 'conv', '.system_generated', 'logs');
  mkdirSync(path.join(brain, 'conv', 'scratch', 'app', 'node_modules', 'dep'), { recursive: true });
  mkdirSync(logs, { recursive: true });
  const dirty: string[] = [];
  watcher = new ClientLogWatcher(brain, (file) => dirty.push(file), () => {}, (file) => isClientLogFile(file, 'antigravity'), (file) => shouldSkipClientLogPath(file, 'antigravity'));
  await watcher.refresh();
  expect(watcher.fallback).toBe(false);
  expect([...folders.keys()].sort()).toEqual([dir, brain, path.join(brain, 'conv'), path.dirname(logs), logs]);
  writeFileSync(path.join(logs, 'transcript.jsonl'), '');
  folders.get(logs)!('rename', 'transcript.jsonl');
  expect(dirty).toEqual([path.join(logs, 'transcript.jsonl')]);
});
