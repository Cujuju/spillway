import { hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createZstdDecompress } from 'node:zlib';
import { readdir, readFile, open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { ClientLogWatcher } from './clientLogWatcher';
import { antigravityLogContext, antigravityOAuthTokenPath, antigravitySummaryDbPath, clientLogKey, isClientLogFile, shouldSkipClientLogPath, t3UserdataDir, type ClientLogProvider } from './clientLogPaths';
import { readAllAntigravityParents, readAntigravityParents } from './antigravityParents';
import { parseClientLine, type LogContext } from './clientLogParser';
import type { ActivityEvent } from '@shared/types';

/** Batch streaming appends at the existing cadence. */
export const CLIENT_LOG_POLL_MS = 30_000;
/** Safety net for watchers that hide dropped events (Node on macOS without fsevents). */
export const CLIENT_LOG_RECONCILE_MS = 5 * 60_000;
/** Bounds burst reconciles requested during a scan so watcher overflows cannot spin. */
export const CLIENT_LOG_RECONCILE_DEBOUNCE_MS = 1_000;
/** Bound renderer progress traffic during large individual files. */
const IMPORT_PROGRESS_INTERVAL_MS = 100;
const CHECKPOINT_ANCHOR_BYTES = 256;
const READ_CHUNK_BYTES = 256 * 1024;
/** Small usage-only lines must not turn a byte-sized read into an unbounded synchronous transaction. */
const MAX_BATCH_LINES = 128;
/** Identity-aware checkpoints; unchanged legacy files adopt identity without replay. */
const CHECKPOINT_VERSION = 2;
export interface Checkpoint { size: number; mtime: number; offset: number; context: LogContext; birthtime: number; dev: string; ino: string; ctime: number; anchor: string; complete?: boolean; version?: number }
export interface ImportSink {
  checkpoint(file: string): string | undefined;
  /** False means only the checkpoint changed; void preserves sinks without accounting feedback. */
  importBatch(file: string, state: string, events: ActivityEvent[]): boolean | void;
  /** Resolves a local login email to a proxy credential's authIndex when known. */
  resolveAccount?(provider: ClientLogProvider, email: string): string | null;
  /** Backfills parentSessionId onto retained sessions whose parent mapping arrived after import. */
  relinkParents?(parents: ReadonlyMap<string, string>): boolean;
}

const oauthEmailCache = new Map<string, { mtimeMs: number; email: string | null }>();
/** Reads `id_token_email` from an Antigravity OAuth token file, cached by mtime. */
export async function readAntigravityOAuthEmail(tokenFile: string): Promise<string | null> {
  const key = clientLogKey(tokenFile);
  try {
    const info = await stat(tokenFile);
    const cached = oauthEmailCache.get(key);
    if (cached && cached.mtimeMs === info.mtimeMs) return cached.email;
    const parsed = JSON.parse(await readFile(tokenFile, 'utf8')) as { id_token_email?: unknown };
    const email = typeof parsed?.id_token_email === 'string' && parsed.id_token_email.trim() ? parsed.id_token_email.trim().toLowerCase() : null;
    oauthEmailCache.set(key, { mtimeMs: info.mtimeMs, email });
    return email;
  } catch {
    return null;
  }
}

export const clientLogRoots = (): { provider: ClientLogProvider; dir: string }[] => {
  const geminiHome = process.env.GEMINI_HOME || path.join(homedir(), '.gemini');
  const t3Userdata = t3UserdataDir();
  return [
    { provider: 'claude', dir: path.join(process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude'), 'projects') },
    { provider: 'codex', dir: path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'sessions') },
    { provider: 'antigravity', dir: path.join(t3Userdata, 'providers', 'antigravity') },
    { provider: 'antigravity', dir: path.join(geminiHome, 'antigravity-cli', 'brain') },
    { provider: 'antigravity', dir: path.join(geminiHome, 'antigravity', 'brain') },
  ];
};
const missing = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');
const NS_PER_SEC = 1_000_000_000n;
const MS_PER_SEC = 1000;
const NS_PER_MS = 1_000_000;
/** Same arithmetic as fs.Stats `*Ms`, which legacy checkpoints stored; a plain ns/1e6 rounds differently. */
const statMs = (ns: bigint) => Number(ns / NS_PER_SEC) * MS_PER_SEC + Number(ns % NS_PER_SEC) / NS_PER_MS;
async function isDirectory(file: string): Promise<boolean> {
  try { return (await stat(file)).isDirectory(); } catch (e) { if (missing(e)) return false; throw e; }
}

export async function* clientLogFiles(dir: string, provider: ClientLogProvider): AsyncGenerator<string> {
  if (shouldSkipClientLogPath(dir, provider)) return;
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) yield* clientLogFiles(file, provider);
      else if (entry.isFile() && isClientLogFile(entry.name, provider)) yield file;
    }
  } catch (e) { if (!missing(e)) throw e; }
}

/** Archives resume at decompressed offsets; replaying compressed bytes never replays committed records. */
async function* archiveChunks(file: string, offset: number): AsyncGenerator<Buffer> {
  const input = createReadStream(file);
  const decoded = input.pipe(createZstdDecompress());
  input.on('error', (error) => decoded.destroy(error));
  try {
    for await (const chunk of decoded) {
      const buffer = chunk as Buffer;
      const skip = Math.min(offset, buffer.length);
      offset -= skip;
      if (skip < buffer.length) yield buffer.subarray(skip);
    }
  } finally { input.destroy(); decoded.destroy(); }
}

/** Checkpoints only complete lines. Partial UTF-8 characters and partial JSON remain unread until the next scan. */
export async function importClientFile(file: string, provider: ClientLogProvider, sink: ImportSink, stopped = () => false): Promise<boolean | 'directory'> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const raw = await stat(file, { bigint: true });
    if (raw.isDirectory()) return 'directory';
    if (!raw.isFile()) return false;
    const key = clientLogKey(file);
    const info = { size: Number(raw.size), mtimeMs: statMs(raw.mtimeNs), birthtimeMs: statMs(raw.birthtimeNs), ctimeMs: statMs(raw.ctimeNs) };
    const identity = { dev: raw.dev.toString(), ino: raw.ino.toString(), ctime: info.ctimeMs };
    const saved = sink.checkpoint(key);
    const archived = file.endsWith('.zst');
    let cp: Checkpoint | undefined = saved ? JSON.parse(saved) : undefined;
    if (cp && cp.version !== CHECKPOINT_VERSION) {
      if (cp.size === info.size && cp.mtime === info.mtimeMs) {
        cp = { ...cp, version: CHECKPOINT_VERSION, birthtime: info.birthtimeMs, ...identity };
        sink.importBatch(key, JSON.stringify(cp), []);
      } else cp = undefined;
    }
    // Some network filesystems expose no stable identity. Metadata and anchors remain authoritative there.
    const hasIdentity = (dev: string, ino: string) => !!dev && !!ino && dev !== '0' && ino !== '0';
    const replaced = cp && hasIdentity(cp.dev, cp.ino) && hasIdentity(identity.dev, identity.ino)
      && (cp.dev !== identity.dev || cp.ino !== identity.ino);
    if (cp && (replaced || (cp.ctime !== info.ctimeMs && cp.size === info.size) || info.size < cp.size || info.mtimeMs < cp.mtime || info.birthtimeMs !== cp.birthtime || (info.mtimeMs !== cp.mtime && (archived || info.size === cp.size)))) cp = undefined;
    if (cp?.complete && cp.size === info.size && cp.mtime === info.mtimeMs) return false;
    let anchorTail: Buffer = Buffer.alloc(0);
    if (!archived) {
      handle = await open(file, 'r');
      if (cp) {
        const tail = Buffer.alloc(Math.min(CHECKPOINT_ANCHOR_BYTES, cp.offset));
        await handle.read(tail, 0, tail.length, cp.offset - tail.length);
        if (cp.anchor === hash('sha256', tail)) anchorTail = tail;
        else cp = undefined;
      }
    }
    const context = cp?.context ?? {};
    let antigravityEmail: string | null = null;
    if (provider === 'antigravity') {
      const derived = antigravityLogContext(file);
      context.session ??= derived.session;
      context.client ??= derived.client;
      const summaryDb = antigravitySummaryDbPath(file);
      if (summaryDb && context.session) {
        const parent = (await readAntigravityParents(summaryDb)).get(context.session);
        if (parent) {
          context.parentSession = parent;
          context.sessionKind = 'subagent';
        }
      }
      if (sink.resolveAccount) {
        const tokenFile = antigravityOAuthTokenPath(file);
        antigravityEmail = tokenFile ? await readAntigravityOAuthEmail(tokenFile) : null;
        context.authIndex = antigravityEmail ? sink.resolveAccount('antigravity', antigravityEmail) : null;
      }
    }
    const applyAccountAtCommit = (events: ActivityEvent[]) => {
      if (!antigravityEmail || !sink.resolveAccount) return;
      const authIndex = sink.resolveAccount('antigravity', antigravityEmail);
      context.authIndex = authIndex;
      for (const e of events) e.authIndex = authIndex;
    };
    let offset = cp?.offset ?? 0;
    let position = offset;
    let pending = Buffer.alloc(0);
    let changed = false;
    async function* chunks(): AsyncGenerator<Buffer> {
      if (archived) { yield* archiveChunks(file, offset); return; }
      while (position < info.size && !stopped()) {
        const buffer = Buffer.alloc(Math.min(READ_CHUNK_BYTES, info.size - position));
        const { bytesRead } = await handle!.read(buffer, 0, buffer.length, position);
        if (!bytesRead) return;
        position += bytesRead;
        yield buffer.subarray(0, bytesRead);
      }
    }
    for await (const buffer of chunks()) {
      if (stopped()) break;
      pending = Buffer.concat([pending, buffer]);
      let end = pending.lastIndexOf(10);
      if (end >= 0) {
        while (end >= 0 && !stopped()) {
          let boundary = -1;
          for (let n = 0; n < MAX_BATCH_LINES; n++) {
            const next = pending.indexOf(10, boundary + 1);
            if (next < 0) break;
            boundary = next;
          }
          end = boundary;
          const events: ActivityEvent[] = [];
          for (const line of pending.subarray(0, end).toString('utf8').split('\n')) {
            const e = parseClientLine(line, provider, context);
            if (e) events.push(e);
          }
          const consumed = end + 1;
          if (!archived) {
            anchorTail = consumed >= CHECKPOINT_ANCHOR_BYTES
              ? pending.subarray(consumed - CHECKPOINT_ANCHOR_BYTES, consumed)
              : Buffer.concat([anchorTail.subarray(Math.max(0, anchorTail.length + consumed - CHECKPOINT_ANCHOR_BYTES)), pending.subarray(0, consumed)]);
          }
          offset += consumed;
          pending = pending.subarray(consumed);
          // An archive reaches EOF only after decompression finishes.
          const complete = !archived && position === info.size && pending.length === 0;
          const state: Checkpoint = { version: CHECKPOINT_VERSION, size: info.size, mtime: info.mtimeMs, offset, context,
            birthtime: info.birthtimeMs, ...identity, anchor: archived ? '' : hash('sha256', anchorTail), ...(complete ? { complete } : {}) };
          if (stopped()) break;
          // Resolve synchronously at commit so credential maps arriving mid-scan attribute the batch.
          applyAccountAtCommit(events);
          const committed = sink.importBatch(key, JSON.stringify(state), events);
          changed = (events.length > 0 && committed !== false) || changed;
          if (complete) return changed;
          await setImmediate();
          end = pending.lastIndexOf(10);
        }
      }
      await setImmediate();
    }
    if (!stopped()) {
      applyAccountAtCommit([]);
      sink.importBatch(key, JSON.stringify({ version: CHECKPOINT_VERSION, size: info.size, mtime: info.mtimeMs, offset, context,
        birthtime: info.birthtimeMs, ...identity, anchor: archived ? '' : hash('sha256', anchorTail), complete: true } satisfies Checkpoint), []);
    }
    return changed;
  } catch (e) { if (!missing(e)) throw e; return false; }
  finally { await handle?.close(); }
}

export function startClientLogSync(sink: ImportSink, changed: () => void, progress: (p: import('@shared/ipc').ActivityImportState) => void = () => {}): () => Promise<void> {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let running: Promise<void>;
  let active = false;
  let debouncing = false;
  const roots = clientLogRoots().map((root) => {
    const state = { ...root, dirty: new Map<string, string>(), watched: false, reconcile: true, refreshWatch: false, lastReconcile: 0 };
    const watcher = new ClientLogWatcher(root.dir, (file) => state.dirty.set(clientLogKey(file), file),
      () => requestReconcile(state), (file) => isClientLogFile(file, root.provider), (file) => shouldSkipClientLogPath(file, root.provider));
    return Object.assign(state, { watcher });
  });
  function requestReconcile(root: { reconcile: boolean; refreshWatch: boolean }) {
    if (stopped) return;
    root.reconcile = true;
    root.refreshWatch = true;
    if (!active && !debouncing) { clearTimeout(timer); running = scan(); }
  }
  const scan = async () => {
    active = true;
    debouncing = false;
    let dirty = false;
    const state: import('@shared/ipc').ActivityImportState = { state: 'importing', filesDone: 0, filesTotal: 0, recordsImported: 0, error: null };
    const pending: { file: string; root: (typeof roots)[number] }[] = [];
    const walk = async (dir: string, root: (typeof roots)[number]) => {
      for await (const file of clientLogFiles(dir, root.provider)) {
        if (stopped) return;
        pending.push({ file, root });
        state.filesTotal++;
      }
    };
    let lastProgress = 0;
    const reportProgress = () => {
      if (Date.now() - lastProgress < IMPORT_PROGRESS_INTERVAL_MS) return;
      progress({ ...state });
      lastProgress = Date.now();
    };
    const counted: ImportSink = {
      checkpoint: (file) => sink.checkpoint(file),
      resolveAccount: sink.resolveAccount ? (provider, email) => sink.resolveAccount!(provider, email) : undefined,
      importBatch: (file, checkpoint, events) => {
        const committed = sink.importBatch(file, checkpoint, events);
        dirty = (events.length > 0 && committed !== false) || dirty;
        state.recordsImported += events.length;
        reportProgress();
        return committed;
      },
    };
    reportProgress();
    try {
      const now = Date.now();
      const work = roots.map((root) => {
        const { reconcile, refreshWatch } = root;
        root.reconcile = false;
        root.refreshWatch = false;
        return { root, reconcile, refreshWatch };
      });
      for (const { root, reconcile, refreshWatch } of work) {
        if (stopped) return;
        const dirtyFiles = [...root.dirty.values()];
        root.dirty.clear();
        const polling = root.watcher.fallback;
        const periodic = root.watcher.needsPeriodicReconcile && now - root.lastReconcile >= CLIENT_LOG_RECONCILE_MS;
        try {
          if (!root.watched || refreshWatch || polling || periodic) {
            await root.watcher.refresh();
            root.watched = true;
          }
          if (reconcile || periodic || polling || root.watcher.fallback) {
            await walk(root.dir, root);
            root.lastReconcile = now;
          } else for (const file of dirtyFiles) {
            if (shouldSkipClientLogPath(file, root.provider)) continue;
            if (isClientLogFile(file, root.provider)) {
              pending.push({ file, root });
              state.filesTotal++;
            } else if (await isDirectory(file)) await walk(file, root);
          }
        } catch (e) {
          root.reconcile = true;
          state.error = `Local usage scan failed: ${String(e)}`;
        }
      }
      reportProgress();
      for (const { file, root } of pending) {
        if (stopped) return;
        try {
          const result = await importClientFile(file, root.provider, counted, () => stopped);
          if (result === 'directory') await walk(file, root);
          else dirty = result || dirty;
        }
        catch (e) { root.dirty.set(clientLogKey(file), file); state.error = `Local usage import failed: ${String(e)}`; console.error('[activity]', file, e); }
        state.filesDone++;
        reportProgress();
      }
      if (sink.relinkParents && !stopped) {
        const parents = await readAllAntigravityParents();
        if (parents.size > 0 && sink.relinkParents(parents)) dirty = true;
      }
      if (dirty && !stopped) changed();
    } catch (e) { state.error = `Local usage scan failed: ${String(e)}`; }
    finally {
      progress({ ...state, state: 'idle' });
      active = false;
      if (!stopped) {
        const scheduledDebounce = roots.some((root) => root.reconcile) && !state.error;
        debouncing = scheduledDebounce;
        timer = setTimeout(() => { running = scan(); }, scheduledDebounce ? CLIENT_LOG_RECONCILE_DEBOUNCE_MS : CLIENT_LOG_POLL_MS);
      }
    }
  };
  running = scan();
  return async () => { stopped = true; clearTimeout(timer); await Promise.all(roots.map((root) => root.watcher.close())); await running; };
}
