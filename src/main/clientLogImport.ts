import { hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createZstdDecompress } from 'node:zlib';
import { readdir, readFile, open, stat } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { antigravityConversationDbPath, antigravityLogContext, antigravityOAuthTokenPath, antigravitySummaryDbPath, clientLogKey, isClientLogFile, shouldSkipClientLogPath, type ClientLogProvider } from './clientLogPaths';
import { fileStamp, readAntigravityParents } from './antigravityParents';
import { readAntigravityConversation, type AgyConversation } from './antigravityConversation';
import { conversationOnlyRecords } from './clientLogAntigravity';
import { parseClientLine, parseClientRecord, type LogContext } from './clientLogParser';
import type { ActivityEvent } from '@shared/types';

const CHECKPOINT_ANCHOR_BYTES = 256;
const READ_CHUNK_BYTES = 256 * 1024;
/** Small usage-only lines must not turn a byte-sized read into an unbounded synchronous transaction. */
const MAX_BATCH_LINES = 128;
/** Identity-aware checkpoints; unchanged legacy files adopt identity without replay. */
const CHECKPOINT_VERSION = 2;
/** `conversation`: stamp of agy's conversation database (null when absent) an Antigravity import last read; a change re-imports. */
export interface Checkpoint { size: number; mtime: number; offset: number; context: LogContext; birthtime: number; dev: string; ino: string; anchor: string; complete?: boolean; version?: number; conversation?: string | null }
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

const missing = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');
const NS_PER_SEC = 1_000_000_000n;
const MS_PER_SEC = 1000;
const NS_PER_MS = 1_000_000;
/** Same arithmetic as fs.Stats `*Ms`, which legacy checkpoints stored; a plain ns/1e6 rounds differently. */
const statMs = (ns: bigint) => Number(ns / NS_PER_SEC) * MS_PER_SEC + Number(ns % NS_PER_SEC) / NS_PER_MS;
export async function isDirectory(file: string): Promise<boolean> {
  try { return (await stat(file)).isDirectory(); } catch (e) { if (missing(e)) return false; throw e; }
}

/** With `failed`, an unreadable directory is reported and skipped so its siblings are still walked; without it, the error throws. */
export async function* clientLogFiles(dir: string, provider: ClientLogProvider, failed?: (dir: string, error: unknown) => void): AsyncGenerator<string> {
  if (shouldSkipClientLogPath(dir, provider)) return;
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch (e) {
    if (missing(e)) return;
    if (!failed) throw e;
    failed(dir, e);
    return;
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* clientLogFiles(file, provider, failed);
    else if (entry.isFile() && isClientLogFile(entry.name, provider)) yield file;
  }
}

const ARCHIVE_SUFFIX = '.zst';
/** The archive's skipped bytes differ from its plain predecessor's; nothing has been yielded yet. */
class PredecessorMismatch extends Error {}

/** Codex compresses a finished rollout in place; its archive resumes from the plain log's checkpoint. Like plain-log resumes, only the 256-byte anchor is verified. */
function plainPredecessor(file: string, sink: ImportSink): Checkpoint | undefined {
  const saved = sink.checkpoint(clientLogKey(file.slice(0, -ARCHIVE_SUFFIX.length)));
  const cp: Checkpoint | undefined = saved ? JSON.parse(saved) : undefined;
  return cp?.version === CHECKPOINT_VERSION && cp.anchor ? cp : undefined;
}

/** Archives resume at decompressed offsets. With `anchor`, the bytes before `offset` must hash to it before anything is yielded. */
async function* archiveChunks(file: string, offset: number, anchor?: string): AsyncGenerator<Buffer> {
  const input = createReadStream(file);
  const decoded = input.pipe(createZstdDecompress());
  input.on('error', (error) => decoded.destroy(error));
  let tail = Buffer.alloc(0);
  try {
    for await (const chunk of decoded) {
      const buffer = chunk as Buffer;
      const skip = Math.min(offset, buffer.length);
      offset -= skip;
      if (anchor !== undefined) {
        tail = Buffer.concat([tail, buffer.subarray(0, skip)]).subarray(-CHECKPOINT_ANCHOR_BYTES);
        if (offset > 0) continue;
        if (hash('sha256', tail) !== anchor) throw new PredecessorMismatch();
        anchor = undefined;
      }
      if (skip < buffer.length) yield buffer.subarray(skip);
    }
    if (anchor !== undefined) throw new PredecessorMismatch();
  } finally { input.destroy(); decoded.destroy(); }
}

interface FileCheckpoint {
  key: string; archived: boolean; cp: Checkpoint | undefined;
  info: { size: number; mtimeMs: number; birthtimeMs: number }; identity: { dev: string; ino: string };
}

/** Stats a log; returns its still-valid checkpoint. Ignores ctime, which metadata-only touches change. Misses a same-size rewrite keeping identity, birthtime and mtime. */
async function readFileCheckpoint(file: string, sink: ImportSink): Promise<FileCheckpoint | 'directory' | 'other'> {
  const raw = await stat(file, { bigint: true });
  if (raw.isDirectory()) return 'directory';
  if (!raw.isFile()) return 'other';
  const key = clientLogKey(file);
  const info = { size: Number(raw.size), mtimeMs: statMs(raw.mtimeNs), birthtimeMs: statMs(raw.birthtimeNs) };
  const identity = { dev: raw.dev.toString(), ino: raw.ino.toString() };
  const saved = sink.checkpoint(key);
  const archived = file.endsWith(ARCHIVE_SUFFIX);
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
  if (cp && (replaced || info.size < cp.size || info.mtimeMs < cp.mtime || info.birthtimeMs !== cp.birthtime || (info.mtimeMs !== cp.mtime && (archived || info.size === cp.size)))) cp = undefined;
  return { key, archived, cp, info, identity };
}

/** Stamp of the conversation database beside an Antigravity transcript; undefined for other logs. */
async function conversationStamp(file: string, provider: ClientLogProvider | null): Promise<string | null | undefined> {
  if (provider !== 'antigravity' && !isClientLogFile(file, 'antigravity')) return undefined;
  const db = antigravityConversationDbPath(file);
  return db ? fileStamp(db) : null;
}

async function upToDate({ cp, info }: FileCheckpoint, file: string): Promise<boolean> {
  if (!cp?.complete || cp.size !== info.size || cp.mtime !== info.mtimeMs) return false;
  const stamp = await conversationStamp(file, null);
  return stamp === undefined || stamp === cp.conversation;
}

/** What a scan must do with a path: import it, walk it as a directory, or skip it. Missing paths are skipped. */
export async function clientFileWork(file: string, sink: ImportSink): Promise<'import' | 'directory' | 'skip'> {
  try {
    const state = await readFileCheckpoint(file, sink);
    if (state === 'directory') return 'directory';
    return state === 'other' || await upToDate(state, file) ? 'skip' : 'import';
  } catch (e) { if (missing(e)) return 'skip'; throw e; }
}

/** Checkpoints only complete lines. Partial UTF-8 characters and partial JSON remain unread until the next scan. */
export async function importClientFile(file: string, provider: ClientLogProvider, sink: ImportSink, stopped = () => false): Promise<boolean | 'directory'> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let restartFromZero: (() => Promise<boolean | 'directory'>) | undefined;
  try {
    const state = await readFileCheckpoint(file, sink);
    if (state === 'directory') return 'directory';
    if (state === 'other' || await upToDate(state, file)) return false;
    const { key, archived, info, identity } = state;
    let { cp } = state;
    const predecessor = archived && !cp && provider === 'codex' ? plainPredecessor(file, sink) : undefined;
    if (predecessor) {
      cp = predecessor;
      // An offset-0 checkpoint of the archive's own stops the retry from adopting the predecessor again.
      restartFromZero = () => {
        sink.importBatch(key, JSON.stringify({ version: CHECKPOINT_VERSION, size: info.size, mtime: info.mtimeMs, offset: 0, context: {},
          birthtime: info.birthtimeMs, ...identity, anchor: '' } satisfies Checkpoint), []);
        return importClientFile(file, provider, sink, stopped);
      };
    }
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
    let conversation: AgyConversation | null = null;
    const conversationState = await conversationStamp(file, provider);
    if (provider === 'antigravity') {
      const db = antigravityConversationDbPath(file);
      conversation = db && conversationState ? await readAntigravityConversation(db) : null;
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
    // Steps only the database holds join the batch that completes the transcript, after every transcript line.
    const conversationEvents = () => conversation
      ? conversationOnlyRecords(conversation, context, (r) => parseClientRecord(r, provider, context, conversation)) : [];
    const finishedConversation = conversationState === undefined ? {} : { conversation: conversationState };
    let offset = cp?.offset ?? 0;
    let position = offset;
    let pending = Buffer.alloc(0);
    let changed = false;
    async function* chunks(): AsyncGenerator<Buffer> {
      if (archived) { yield* archiveChunks(file, offset, predecessor?.anchor); return; }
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
            const e = parseClientLine(line, provider, context, conversation);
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
          if (complete) events.push(...conversationEvents());
          const state: Checkpoint = { version: CHECKPOINT_VERSION, size: info.size, mtime: info.mtimeMs, offset, context,
            birthtime: info.birthtimeMs, ...identity, anchor: archived ? '' : hash('sha256', anchorTail), ...(complete ? { complete, ...finishedConversation } : {}) };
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
      const events = conversationEvents();
      applyAccountAtCommit(events);
      const committed = sink.importBatch(key, JSON.stringify({ version: CHECKPOINT_VERSION, size: info.size, mtime: info.mtimeMs, offset, context,
        birthtime: info.birthtimeMs, ...identity, anchor: archived ? '' : hash('sha256', anchorTail), complete: true, ...finishedConversation } satisfies Checkpoint), events);
      changed = (events.length > 0 && committed !== false) || changed;
    }
    return changed;
  } catch (e) {
    if (e instanceof PredecessorMismatch && restartFromZero) return restartFromZero();
    if (!missing(e)) throw e;
    return false;
  }
  finally { await handle?.close(); }
}
