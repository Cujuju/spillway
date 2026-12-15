import { zstdCompressSync } from 'node:zlib';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { nativeHandles, native, handles, dir, log, stop, line, progress, waitIdle, file, start, poll, nativeRoot, mkdir, writeFile, appendFile, rm, stat, readdir, rename, CLIENT_LOG_POLL_MS, CLIENT_LOG_RECONCILE_MS, clientLogRoots, ClientLogWatcher, CLIENT_LOG_WATCH_RETRY_MS, loadNativeClientLogEvents } from './clientLogWatcher.fixture';

it('uses native events for appends and stays idle beyond the old reconciliation interval', async () => {
  vi.mocked(loadNativeClientLogEvents).mockResolvedValue(native);
  await writeFile(file(), line('first')); await start();
  vi.mocked(stat).mockClear(); vi.mocked(readdir).mockClear();
  for (let n = 0; n < 2 * CLIENT_LOG_RECONCILE_MS / CLIENT_LOG_POLL_MS; n++) await poll();
  expect(readdir).not.toHaveBeenCalled(); expect(stat).not.toHaveBeenCalled();
  await appendFile(file(), line('append'));
  nativeRoot().emit(path.join(nativeRoot().dir, 'projects', 'old', 'subagents', 'old.jsonl'), 0);
  await poll();
  expect(log.totalsList().reduce((n, t) => n + t.requests, 0)).toBe(2);
  expect(readdir).not.toHaveBeenCalled();
  await stop!();
  expect(nativeHandles.every((h) => h.stop.mock.calls.length === 1)).toBe(true);
});

// Every rescan flag shares one mask; UserDropped is also covered by the recovery-retry test below.
it('recovers missed native events on MustScanSubDirs, including flags outside the client subtree', async () => {
  vi.mocked(loadNativeClientLogEvents).mockResolvedValue(native);
  await start(); await writeFile(file(), line('missed'));
  const old = nativeRoot();
  const done = waitIdle(); old.emit(old.dir, native.constants.MustScanSubDirs); await done;
  expect(log.totalsList()).toHaveLength(1);
  expect(old.stop).toHaveBeenCalledTimes(1);
  vi.mocked(readdir).mockClear();
  old.emit(old.dir, native.constants.MustScanSubDirs);
  await poll(); expect(readdir).not.toHaveBeenCalled();
});

it('finds populated native directory moves without descendant notifications', async () => {
  vi.mocked(loadNativeClientLogEvents).mockResolvedValue(native);
  await start();
  const nested = path.join(dir, 'projects', 'archive.jsonl', 'nested');
  await mkdir(nested, { recursive: true }); await writeFile(path.join(nested, 'child.jsonl'), line('moved'));
  vi.mocked(readdir).mockClear();
  const refresh = vi.spyOn(ClientLogWatcher.prototype, 'refresh');
  nativeRoot().emit(path.join(nativeRoot().dir, 'projects', 'archive.jsonl'), native.constants.ItemIsDir | native.constants.ItemRenamed);
  await poll(); expect(log.totalsList()).toHaveLength(1);
  expect(vi.mocked(readdir).mock.calls.map(([dir]) => dir)).toEqual([path.dirname(nested), nested]);
  expect(refresh).not.toHaveBeenCalled();
});

it('ignores unrelated native paths and follows missing ancestors and root replacement', async () => {
  vi.mocked(loadNativeClientLogEvents).mockResolvedValue(native);
  await rm(path.join(dir, 'projects'), { recursive: true });
  await start(); vi.mocked(readdir).mockClear();
  nativeRoot().emit(path.join(nativeRoot().dir, 'unrelated.jsonl'), 0);
  await poll(); expect(readdir).not.toHaveBeenCalled();
  await mkdir(path.dirname(file()), { recursive: true }); await writeFile(file(), line('new-root'));
  let done = waitIdle();
  nativeRoot().emit(path.join(nativeRoot().dir, 'projects'), native.constants.ItemIsDir | native.constants.ItemCreated);
  await done; expect(log.totalsList()).toHaveLength(1);
  await rename(path.join(dir, 'projects'), path.join(dir, 'retired'));
  await mkdir(path.dirname(file()), { recursive: true }); await writeFile(file(), line('replaced'));
  const current = nativeHandles.findLast((h) => h.dir === nativeRoot().dir)!;
  done = waitIdle(); current.emit(path.join(current.dir, 'projects'), native.constants.ItemIsDir | native.constants.ItemRenamed);
  await done; expect(log.totalsList().reduce((n, t) => n + t.requests, 0)).toBe(2);
});

it('uses the Node watcher when the optional fsevents module is missing', async () => {
  const { configureFseventsHost, startFseventsHost } = await vi.importActual<typeof import('./nativeClientLogWatcher')>('./nativeClientLogWatcher');
  configureFseventsHost(path.join(import.meta.dirname, 'fseventsHost.ts'));
  // Runs in the host process: make its fsevents require fail as an uninstalled optional dependency does.
  const missing = `import { registerHooks } from 'node:module';
    registerHooks({ resolve(id, context, next) {
      if (id === 'fsevents') throw Object.assign(new Error("Cannot find module 'fsevents'"), { code: 'MODULE_NOT_FOUND' });
      return next(id, context);
    } });`;
  await expect(startFseventsHost(['--import', `data:text/javascript,${encodeURIComponent(missing)}`])).resolves.toBeNull();
});

it.each(['load', 'watch', 'stream'])('polls when native %s fails, then retries and returns to event-only mode', async (failure) => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  if (failure === 'load') vi.mocked(loadNativeClientLogEvents).mockRejectedValue(new Error('host failed to start'));
  else if (failure === 'watch') vi.mocked(loadNativeClientLogEvents).mockResolvedValue({ ...native, watch: () => { throw new Error('stream unavailable'); } });
  else vi.mocked(loadNativeClientLogEvents).mockResolvedValue(native);
  await start();
  if (failure === 'stream') {
    for (const handle of nativeHandles.splice(0)) handle.failed(new Error('fsevents host exited'));
    vi.mocked(loadNativeClientLogEvents).mockRejectedValue(new Error('host still down'));
  }
  await writeFile(file(), line('fallback')); await poll();
  expect(log.totalsList()).toHaveLength(1);
  vi.mocked(loadNativeClientLogEvents).mockResolvedValue(native);
  for (let n = 0; n < CLIENT_LOG_WATCH_RETRY_MS / CLIENT_LOG_POLL_MS; n++) await poll();
  expect(nativeHandles).toHaveLength(clientLogRoots().length);
  vi.mocked(readdir).mockClear();
  for (let n = 0; n < 2 * CLIENT_LOG_RECONCILE_MS / CLIENT_LOG_POLL_MS; n++) await poll();
  expect(readdir).not.toHaveBeenCalled();
});

it('retries a failed native recovery scan without requiring another event or a periodic sweep', async () => {
  vi.mocked(loadNativeClientLogEvents).mockResolvedValue(native);
  await start(); await writeFile(file(), line('missed'));
  vi.mocked(readdir).mockRejectedValueOnce(new Error('temporarily unavailable'));
  const done = waitIdle();
  nativeRoot().emit(nativeRoot().dir, native.constants.UserDropped);
  await done;
  expect(progress.mock.calls.at(-1)?.[0].error).toContain('temporarily unavailable');
  await poll();
  expect(log.totalsList()).toHaveLength(1);
  expect(progress.mock.calls.at(-1)?.[0].error).toBeNull();
});

it.each(['Node', 'native'])('ignores Antigravity artifact events and imports bare transcripts with %s watches', async (transport) => {
  if (transport === 'native') vi.mocked(loadNativeClientLogEvents).mockResolvedValue(native);
  await start();
  const brain = path.join(dir, 'gemini', 'antigravity', 'brain');
  const send = (file: string, directory: boolean) => {
    const relative = path.relative(brain, file);
    if (transport === 'native') {
      const stream = nativeHandles.find((h) => path.basename(h.dir) === 'antigravity')!;
      const flags = native.constants.ItemRenamed | (directory ? native.constants.ItemIsDir : 0);
      stream.emit(path.join(stream.dir, 'brain', relative), flags);
    } else handles.find((h) => h.dir === brain && h.recursive)!.emit('rename', relative);
  };
  const session = path.join(brain, 'conv-1');
  const refresh = vi.spyOn(ClientLogWatcher.prototype, 'refresh');
  vi.mocked(stat).mockClear(); vi.mocked(readdir).mockClear();
  for (const artifact of ['.system_generated/steps/1', '.system_generated/messages', '.system_generated/tasks',
    '.system_generated/undelivered', 'logs/chunks', 'logs/media', 'scratch', '.user_uploaded']) {
    const directory = path.join(session, artifact);
    const transcript = path.join(directory, 'transcript.jsonl');
    await mkdir(directory, { recursive: true }); await writeFile(transcript, '');
    send(directory, true); send(transcript, false);
  }
  await poll();
  expect(stat).not.toHaveBeenCalled(); expect(readdir).not.toHaveBeenCalled(); expect(refresh).not.toHaveBeenCalled();

  const step = (idx: number) => JSON.stringify({
    step_index: idx, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-10-30T12:00:00Z',
    model: 'gemini-4-neon-medium', input_tokens: 100, output_tokens: 20,
  }) + '\n';
  const plain = path.join(session, 'logs', 'transcript.jsonl');
  const archive = `${plain}.zst`;
  await writeFile(plain, step(1));
  await writeFile(archive, zstdCompressSync(step(2)));
  send(plain, false); send(archive, false);
  await poll();
  expect(log.totalsList().reduce((n, t) => n + t.requests, 0)).toBe(2);
  expect(readdir).not.toHaveBeenCalled(); expect(refresh).not.toHaveBeenCalled();
});

it('watches Antigravity transcript.jsonl appends, ignores transcript_full.jsonl, and deduplicates with proxy', async () => {
  const agRoot = path.join(dir, 't3', 'providers', 'antigravity');
  const logsDir = path.join(agRoot, 'acct', 'antigravity-acp', 'brain', 'conv-1', '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  const transcript = path.join(logsDir, 'transcript.jsonl');
  const full = path.join(logsDir, 'transcript_full.jsonl');
  const step = (idx: number, at: string, input: number, cached: number, output: number) => JSON.stringify({
    step_index: idx, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at,
    model: 'gemini-4-neon-medium', input_tokens: input, cache_read_tokens: cached, output_tokens: output,
  }) + '\n';
  const firstAt = '2026-10-30T12:00:00Z';
  await writeFile(transcript, step(1, firstAt, 100, 400, 20));
  await writeFile(full, step(1, firstAt, 100, 400, 20));
  // Pre-seed a matching proxied request so initial import reconciles instead of double-counting.
  log.append({
    at: firstAt, requestId: 'proxy-ag-1', upstreamId: null, source: 'proxy', selectionId: null,
    provider: 'antigravity', model: 'gemini-4-neon-medium', authIndex: 'acct-1', stream: true, failed: false,
    statusCode: 200, error: null, latencyMs: 500, ttftMs: 100, inputTokens: 500, outputTokens: 20,
    cachedTokens: 400, cacheWriteTokens: 0, sessionId: 'agy:conv-1', movedFrom: null,
    userAgent: null, client: 'antigravity-acp',
  });
  await start();
  expect(log.totalsList().reduce((n, t) => n + t.requests, 0)).toBe(1);
  expect(log.coverage().clients).toEqual([expect.objectContaining({ provider: 'antigravity', client: 'antigravity-acp', requests: 1, viaProxy: 1 })]);
  const agWatch = handles.findLast((h) => h.dir === agRoot && h.recursive)!;
  vi.mocked(stat).mockClear();
  await appendFile(full, step(2, '2026-10-30T12:01:00Z', 50, 500, 10));
  agWatch.emit('change', path.relative(agRoot, full));
  await poll();
  expect(stat).not.toHaveBeenCalled();
  await appendFile(transcript, step(2, '2026-10-30T12:01:00Z', 50, 500, 10));
  agWatch.emit('change', path.relative(agRoot, transcript));
  await poll();
  expect(log.totalsList().reduce((n, t) => n + t.requests, 0)).toBe(2);
});
