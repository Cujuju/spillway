import { chmodSync, globSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, watchFile, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { watchConfigFile } from './configFileWatch';

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return { ...actual, watchFile: vi.fn(actual.watchFile) };
});
const POLL_MS = 250;
/** Kept well above the poll: a loaded runner can delay one. */
const POLLED = { timeout: 5_000 };

/** Four polled waits, the baseline and the wait after stop. */
const POLLING_TEST_MS = 25_000;
/** Allowed fs.watch users: the client log watcher runs on the activity worker; the proxy log tailer watches one file (kqueue). */
const READ_ONLY = 0o444;
const READ_WRITE = 0o644;
const FS_WATCH_ALLOWED = new Set(['clientLogWatcher.ts', 'proxyLogTailer.ts']);
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it('is the main process way to follow a file: no other module calls fs.watch', () => {
  const offenders = globSync('src/main/**/*.ts')
    .filter((file) => !file.endsWith('.test.ts') && !FS_WATCH_ALLOWED.has(path.basename(file)))
    .filter((file) => /import\s*\{[^}]*\bwatch\b[^}]*\}\s*from\s*'node:fs'|\bfs\.watch\(/.test(readFileSync(file, 'utf8')));
  expect(offenders).toEqual([]);
});

it('polls once a second by default', () => {
  const file = path.join(os.tmpdir(), 'spillway-config-watch-absent.yaml');
  watchConfigFile(file, () => {})();
  expect(watchFile).toHaveBeenLastCalledWith(file, { interval: 1_000, persistent: false }, expect.any(Function));
});

it('reports creation, edits, permission changes and mtime-preserving rewrites, and nothing after stop', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-config-watch-'));
  dirs.push(dir);
  const file = path.join(dir, 'config.yaml');
  const onChange = vi.fn();
  const stop = watchConfigFile(file, onChange, POLL_MS);
  try {
    // watchFile takes its first stat asynchronously; a change before it lands in the baseline.
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    writeFileSync(file, 'one');
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1), POLLED);
    writeFileSync(file, 'longer two');
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(2), POLLED);
    // Same size, mtime restored (cp -p, rsync -a): only ctime moves.
    const { mtime } = statSync(file);
    writeFileSync(file, 'longer 2wo');
    utimesSync(file, mtime, mtime);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(3), POLLED);
    // Read-only: the one mode change Windows reports.
    chmodSync(file, READ_ONLY);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(4), POLLED);
  } finally { stop(); }
  // Writable again, so cleanup can delete it on Windows.
  chmodSync(file, READ_WRITE);
  await new Promise((resolve) => setTimeout(resolve, 2 * POLL_MS));
  expect(onChange).toHaveBeenCalledTimes(4);
}, POLLING_TEST_MS);
