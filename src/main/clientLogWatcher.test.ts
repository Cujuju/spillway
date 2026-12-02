import { chmod } from 'node:fs/promises';
import path from 'node:path';
import { assert, expect, it, vi } from 'vitest';
import { parseClientLine } from './clientLogParser';
import { handles, dir, log, stop, line, progress, waitIdle, changed, file, start, poll, root, onPlatform, watch, mkdir, writeFile, appendFile, rm, stat, readdir, utimes, rename, CLIENT_LOG_POLL_MS, CLIENT_LOG_RECONCILE_MS, CLIENT_LOG_RECONCILE_DEBOUNCE_MS, clientLogRoots, importClientFile, ClientLogWatcher, CLIENT_LOG_WATCH_RETRY_MS } from './clientLogWatcher.fixture';

it('imports old-file appends without walking and does no filesystem work on an idle poll', async () => {
  await writeFile(file(), line('a')); await start();
  vi.mocked(stat).mockClear(); vi.mocked(readdir).mockClear();
  await poll();
  expect(stat).not.toHaveBeenCalled(); expect(readdir).not.toHaveBeenCalled();
  await appendFile(file(), line('b'));
  root().emit('change', path.relative(path.join(dir, 'projects'), file()));
  await poll();
  // The work check stats once; the import re-stats so its snapshot is taken just before it opens the file.
  expect(readdir).not.toHaveBeenCalled(); expect(stat).toHaveBeenCalledTimes(2);
  expect(log.totalsList().reduce((n, t) => n + t.requests, 0)).toBe(2);
});

it.each([false, true])('retries only an unreadable directory and still imports its siblings (stat fails too: %s)', async (statFails) => {
  const projects = path.join(dir, 'projects');
  const blocked = path.join(projects, 'old');
  await mkdir(path.join(projects, 'sibling'));
  await writeFile(path.join(projects, 'sibling', 'a.jsonl'), line('a'));
  const denied = () => Object.assign(new Error('denied'), { code: 'EPERM' });
  const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(readdir).mockImplementation((async (target: string, options: never) => {
    if (target === blocked) throw denied();
    const entries = await real.readdir(target, options) as unknown as { name: string }[];
    // List the blocked folder first, so an aborted walk would never reach the sibling.
    return target === projects ? entries.sort((a, b) => Number(b.name === 'old') - Number(a.name === 'old')) : entries;
  }) as never);
  vi.mocked(stat).mockImplementation((async (target: string, options: never) => {
    if (statFails && target === blocked) throw denied();
    return real.stat(target, options);
  }) as never);
  await start();
  expect(log.totalsList().reduce((n, t) => n + t.requests, 0)).toBe(1);
  expect(progress.mock.calls.at(-1)?.[0].error).toContain('denied');
  for (let n = 0; n < 2; n++) {
    vi.mocked(readdir).mockClear();
    await poll();
    expect(vi.mocked(readdir).mock.calls.map(([target]) => target)).toEqual(statFails ? [] : [blocked]);
    expect(progress.mock.calls.at(-1)?.[0].error).toContain('denied');
  }
});

it.each(['null', 'error', 'replacement'])('reconciles only the affected root immediately on %s', async (event) => {
  await start(); vi.mocked(readdir).mockClear();
  const projects = root().dir;
  const siblings = handles.filter((h) => h.dir !== dir && h.dir !== projects);
  const done = waitIdle();
  if (event === 'null') root().emit('change', null);
  else if (event === 'error') root().handle.emit('error', new Error('lost watch'));
  else handles.find((h) => h.dir === dir)!.emit('rename', 'projects');
  await vi.advanceTimersByTimeAsync(0); await done;
  expect(vi.mocked(readdir).mock.calls.map(([dir]) => dir)).toEqual([projects, path.join(projects, 'old'), path.join(projects, 'old', 'subagents')]);
  expect(handles.filter((h) => h.dir !== dir && h.dir !== projects)).toEqual(siblings);
  for (const sibling of siblings) expect(sibling.handle.close).not.toHaveBeenCalled();
  await stop!();
  expect(handles.every((h) => h.handle.close.mock.calls.length === 1)).toBe(true);
  const oldHandles = handles.slice();
  await start();
  expect(oldHandles.every((h) => h.handle.close.mock.calls.length === 1)).toBe(true);
  expect(handles.length).toBeGreaterThan(oldHandles.length);
});

it('falls back to polling if watch creation fails and logs once', async () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(watch).mockImplementation(() => { throw new Error('unsupported'); });
  await start(); await writeFile(file(), line('new')); await poll();
  expect(log.totalsList()).toHaveLength(1);
  await poll(); expect(warning).toHaveBeenCalledTimes(clientLogRoots().length); // Once per root.
});

it('re-arms the recursive watch around a denied folder', async () => {
  const projects = path.join(dir, 'projects');
  const denied = path.join(projects, 'denied');
  const dirty = vi.fn();
  const watcher = new ClientLogWatcher(projects, dirty, vi.fn());
  const mock = vi.mocked(watch);
  mock.mockImplementationOnce(mock.getMockImplementation()!).mockImplementationOnce(() => {
    throw Object.assign(new Error('denied'), { code: 'EACCES', path: denied });
  });
  try {
    await watcher.refresh();
    expect(watcher.fallback).toBe(false);
    expect(dirty).toHaveBeenCalledWith(denied);
    const [target, options] = mock.mock.lastCall!;
    expect(target).toBe(projects);
    expect(options).toMatchObject({ recursive: true });
    assert('ignore' in options && typeof options.ignore === 'function');
    expect(options.ignore('denied')).toBe(true);
    expect(options.ignore(path.join('denied', 'child'))).toBe(true);
    expect(options.ignore('readable')).toBe(false);
  } finally { await watcher.close(); }
});

it.runIf(process.platform === 'linux' && process.getuid?.() !== 0)('watches readable siblings and restores a folder after chmod', async () => {
  vi.useRealTimers();
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
  vi.mocked(watch).mockImplementation(fs.watch);
  const projects = path.join(dir, 'projects');
  const denied = path.join(projects, 'denied');
  const existing = path.join(projects, 'readable', 'nested', 'existing.jsonl');
  const restored = path.join(denied, 'new.jsonl');
  const dirty = vi.fn();
  const watcher = new ClientLogWatcher(projects, dirty, vi.fn());
  await mkdir(path.dirname(existing), { recursive: true }); await writeFile(existing, '');
  await mkdir(denied);
  try {
    await chmod(denied, 0o000); await watcher.refresh();
    expect(watcher.fallback).toBe(false);
    expect(dirty).toHaveBeenCalledWith(denied);
    await appendFile(existing, 'append\n');
    await vi.waitFor(() => expect(dirty).toHaveBeenCalledWith(existing));
    await chmod(denied, 0o755); await watcher.refresh();
    await writeFile(restored, '');
    await vi.waitFor(() => expect(dirty).toHaveBeenCalledWith(restored));
  } finally { await watcher.close(); await chmod(denied, 0o755); }
});

it('discovers a missing root from its nearest existing ancestor', async () => {
  await rm(path.join(dir, 'projects'), { recursive: true }); await start();
  await mkdir(path.dirname(file()), { recursive: true }); await writeFile(file(), line('appeared'));
  const done = waitIdle(); handles.find((h) => h.dir === dir)!.emit('rename', 'projects');
  await vi.advanceTimersByTimeAsync(0); await done;
  expect(log.totalsList()).toHaveLength(1); expect(root()).toBeDefined();
});

it.each(['darwin', 'linux'] as const)('reconciles at five minutes on a %s Node watcher that hides drops', async (platform) => {
  const restore = onPlatform(platform);
  try {
    await start(); await writeFile(file(), line('missed'));
    const refresh = vi.spyOn(ClientLogWatcher.prototype, 'refresh');
    for (let n = 0; n < CLIENT_LOG_RECONCILE_MS / CLIENT_LOG_POLL_MS; n++) await poll();
    expect(log.totalsList()).toHaveLength(1);
    expect(refresh).toHaveBeenCalledTimes(clientLogRoots().length);
  } finally { restore(); }
});

it('never sweeps on a timer on Windows, whose watcher reports drops', async () => {
  const restore = onPlatform('win32');
  try {
    await start(); vi.mocked(readdir).mockClear();
    for (let n = 0; n < 2 * CLIENT_LOG_RECONCILE_MS / CLIENT_LOG_POLL_MS; n++) await poll();
    expect(readdir).not.toHaveBeenCalled();
  } finally { restore(); }
});

it('retains events arriving during an active scan for the next poll', async () => {
  await writeFile(file(), line('first'));
  const original = log.importBatch.bind(log);
  let injected = false;
  vi.spyOn(log, 'importBatch').mockImplementation((f, s, events) => {
    if (!injected && events.length) { injected = true; root().emit('change', path.relative(path.join(dir, 'projects'), file())); }
    return original(f, s, events);
  });
  await start();
  await appendFile(file(), line('later'));
  await poll();
  expect(log.totalsList().reduce((n, t) => n + t.requests, 0)).toBe(2);
});

it('debounces overflow received during a scan and coalesces follow-ups during the debounce window', async () => {
  await writeFile(file(), line('first'));
  const original = log.importBatch.bind(log);
  vi.spyOn(log, 'importBatch').mockImplementationOnce((...args) => {
    root().emit('change', null);
    return original(...args);
  });
  await start();
  vi.mocked(readdir).mockClear();
  // A second overflow during the debounce window must not cancel the timer and run early.
  root().emit('change', null);
  await vi.advanceTimersByTimeAsync(CLIENT_LOG_RECONCILE_DEBOUNCE_MS - 1);
  expect(readdir).not.toHaveBeenCalled();
  const done = waitIdle();
  await vi.advanceTimersByTimeAsync(1); await done;
  expect(readdir).toHaveBeenCalledWith(root().dir, { withFileTypes: true });
});

it('emits resets for coverage-only matches and usage replacement, but not replay', async () => {
  const first = line('matched');
  const event = parseClientLine(first, 'claude', {})!;
  log.append({ ...event, source: 'proxy', requestId: 'proxy', authIndex: 'account' });
  expect(log.coverage().clients).toEqual([]);
  await writeFile(file(), first); await start();
  expect(log.coverage().clients).toEqual([expect.objectContaining({ requests: 1, viaProxy: 1 })]);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(log.totalsList().reduce((n, t) => n + t.requests, 0)).toBe(1);
  await appendFile(file(), line('matched', 5)); root().emit('change', path.relative(path.join(dir, 'projects'), file()));
  await poll(); // Matched proxy usage remains authoritative.
  await appendFile(file(), line('local', 2)); root().emit('change', path.relative(path.join(dir, 'projects'), file()));
  await poll();
  const before = changed.mock.calls.length;
  await appendFile(file(), line('local', 8)); root().emit('change', path.relative(path.join(dir, 'projects'), file()));
  await poll(); expect(changed).toHaveBeenCalledTimes(before + 1);
  const totals = log.totalsList();
  const info = await stat(file()); await utimes(file(), info.atime, new Date(info.mtimeMs - 10_000));
  await importClientFile(file(), 'claude', log);
  expect(log.totalsList()).toEqual(totals);
});

it.each([false, true])('delivers clock-controlled long-scan progress and final idle (cancel: %s)', async (cancel) => {
  await writeFile(file(), Array.from({ length: 1000 }, (_, i) => line(String(i))).join(''));
  const original = log.importBatch.bind(log);
  let batches = 0;
  vi.spyOn(log, 'importBatch').mockImplementation((...args) => {
    vi.setSystemTime(Date.now() + 100);
    const result = original(...args); batches++;
    if (cancel && batches === 2) void stop!();
    return result;
  });
  await start();
  const updates = progress.mock.calls.map(([p]) => p);
  expect(updates.filter((p) => p.state === 'importing').length).toBeGreaterThan(2);
  expect(updates.at(-1)?.state).toBe('idle');
  expect(updates.at(-1)?.recordsImported).toBe(cancel ? 256 : 1000);
  expect(JSON.parse(log.checkpoint(file())!).complete).toBe(cancel ? undefined : true);
});

it('bounds repeated asynchronous failures to one immediate scan and recovers on the retry cadence', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await start();
  const failed = root();
  const count = handles.length;
  vi.mocked(readdir).mockClear();
  const done = waitIdle();
  failed.handle.emit('error', new Error('lost'));
  await done;
  const walks = vi.mocked(readdir).mock.calls.length;
  for (let n = 0; n < 5; n++) failed.handle.emit('error', new Error('still lost'));
  await vi.advanceTimersByTimeAsync(0);
  expect(readdir).toHaveBeenCalledTimes(walks);
  expect(handles.filter((h) => h.dir === failed.dir && h.recursive)).toHaveLength(1);
  expect(handles.length).toBeGreaterThanOrEqual(count);
  for (let n = 0; n < CLIENT_LOG_WATCH_RETRY_MS / CLIENT_LOG_POLL_MS; n++) await poll();
  expect(root()).not.toBe(failed);
  vi.mocked(readdir).mockClear();
  await poll();
  expect(readdir).not.toHaveBeenCalled();
  await stop!();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['archive.jsonl', 'x.jsonl.zst', 'ordinary'])('discovers populated renamed directories named %s', async (name) => {
  await start();
  const source = path.join(dir, 'staged');
  await mkdir(path.join(source, 'nested'), { recursive: true });
  await writeFile(path.join(source, 'nested', 'child.jsonl'), line('child'));
  const destination = path.join(root().dir, name);
  await rename(source, destination);
  vi.mocked(readdir).mockClear();
  const refresh = vi.spyOn(ClientLogWatcher.prototype, 'refresh');
  root().emit('rename', name); await poll();
  expect(vi.mocked(readdir).mock.calls.map(([dir]) => dir)).toEqual([destination, path.join(destination, 'nested')]);
  expect(refresh).not.toHaveBeenCalled();
  expect(log.totalsList().reduce((n, t) => n + t.requests, 0)).toBe(1);
  const batch = vi.spyOn(log, 'importBatch');
  root().emit('change', name); await poll();
  expect(batch).not.toHaveBeenCalled();
  expect(progress.mock.calls.at(-1)?.[0].error).toBeNull();
  await poll(); expect(batch).not.toHaveBeenCalled();
});

it('retries a failed import on the next poll', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await start(); await writeFile(file(), line('retry'));
  vi.spyOn(log, 'importBatch').mockImplementationOnce(() => { throw new Error('locked'); });
  root().emit('change', path.relative(path.join(dir, 'projects'), file()));
  await poll(); expect(log.totalsList()).toHaveLength(0);
  await poll(); expect(log.totalsList()).toHaveLength(1);
});

it('advances through multiple missing ancestors', async () => {
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'missing', 'config'));
  await start();
  await mkdir(path.join(dir, 'missing'));
  let done = waitIdle(); handles.findLast((h) => h.dir === dir)!.emit('rename', 'missing'); await done;
  await mkdir(path.join(dir, 'missing', 'config'));
  done = waitIdle(); handles.findLast((h) => h.dir === path.join(dir, 'missing'))!.emit('rename', 'config'); await done;
  const projects = path.join(dir, 'missing', 'config', 'projects');
  await mkdir(projects); await writeFile(path.join(projects, 'a.jsonl'), line('deep'));
  done = waitIdle(); handles.findLast((h) => h.dir === path.dirname(projects))!.emit('rename', 'projects'); await done;
  expect(log.totalsList()).toHaveLength(1);
});

it('requests only one immediate reconciliation across repeated failing watcher creations', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const reconcile = vi.fn();
  const watcher = new ClientLogWatcher(path.join(dir, 'projects'), vi.fn(), reconcile);
  try {
    await watcher.refresh();
    for (let n = 0; n < 4; n++) {
      root().handle.emit('error', new Error('lost'));
      expect(watcher.fallback).toBe(true);
      await watcher.refresh();
      expect(watcher.fallback).toBe(true);
      vi.setSystemTime(Date.now() + CLIENT_LOG_WATCH_RETRY_MS);
      await watcher.refresh();
    }
    expect(reconcile).toHaveBeenCalledTimes(1);
  } finally { await watcher.close(); }
});

it.each([['archive.jsonl', 'rename'], ['x.jsonl.zst', 'rename'], ['archive.jsonl', 'change']])('discovers a newly populated directory named %s from a %s event', async (name, event) => {
  await start();
  const nested = path.join(dir, 'projects', name, 'nested');
  await mkdir(nested, { recursive: true }); await writeFile(path.join(nested, 'child.jsonl'), line('created'));
  root().emit(event, name); await poll();
  expect(log.totalsList()).toHaveLength(1);
  expect(progress.mock.calls.at(-1)?.[0].error).toBeNull();
});

it('imports a newly created log file without a full walk', async () => {
  await start(); vi.mocked(readdir).mockClear();
  await writeFile(path.join(dir, 'projects', 'new.jsonl'), line('fresh'));
  root().emit('rename', 'new.jsonl'); await poll();
  expect(readdir).not.toHaveBeenCalled();
  expect(log.totalsList()).toHaveLength(1);
});
