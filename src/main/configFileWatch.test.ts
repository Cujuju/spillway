import { chmodSync, globSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CONFIG_FILE_POLL_MS, watchConfigFile } from './configFileWatch';

/** One baseline poll, four waits of up to five polls, and two polls after stop. */
const POLLING_TEST_MS = 25 * CONFIG_FILE_POLL_MS;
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

it('reports creation, edits, permission changes and mtime-preserving rewrites, and nothing after stop', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-config-watch-'));
  dirs.push(dir);
  const file = path.join(dir, 'config.yaml');
  const onChange = vi.fn();
  const stop = watchConfigFile(file, onChange);
  try {
    // watchFile takes its first stat asynchronously; a change before it lands in the baseline.
    await new Promise((resolve) => setTimeout(resolve, CONFIG_FILE_POLL_MS));
    writeFileSync(file, 'one');
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1), { timeout: 5 * CONFIG_FILE_POLL_MS });
    writeFileSync(file, 'longer two');
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(2), { timeout: 5 * CONFIG_FILE_POLL_MS });
    // Same size, mtime restored (cp -p, rsync -a): only ctime moves.
    const { mtime } = statSync(file);
    writeFileSync(file, 'longer 2wo');
    utimesSync(file, mtime, mtime);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(3), { timeout: 5 * CONFIG_FILE_POLL_MS });
    // Read-only: the one mode change Windows reports.
    chmodSync(file, READ_ONLY);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(4), { timeout: 5 * CONFIG_FILE_POLL_MS });
  } finally { stop(); }
  // Writable again, so cleanup can delete it on Windows.
  chmodSync(file, READ_WRITE);
  await new Promise((resolve) => setTimeout(resolve, 2 * CONFIG_FILE_POLL_MS));
  expect(onChange).toHaveBeenCalledTimes(4);
}, POLLING_TEST_MS);
