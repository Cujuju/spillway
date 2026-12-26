import { hash } from 'node:crypto';
import { readdir, readFile, open, stat } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { antigravityConversationDbPath, antigravityLogContext, antigravityOAuthTokenPath, antigravitySummaryDbPath, clientLogKey, codexMovedPath, isClientLogFile, shouldSkipClientLogPath, type ClientLogProvider } from './clientLogPaths';
import { fileStamp, readAntigravityParents } from './antigravityParents';
import { ARCHIVE_SUFFIX, archiveChunks, CHECKPOINT_ANCHOR_BYTES, PredecessorMismatch, verifyArchivePrefix } from './clientLogArchive';
import { readAntigravityConversation } from './antigravityConversation';
import { awaitsConversation, conversationOnlyRecords, expectsResponse } from './clientLogAntigravity';
import { parseClientRecord, parseLogRecord, type LogContext } from './clientLogParser';
import { projectWorkspace } from './projectFolder';
import type { ActivityEvent } from '@shared/types';

const READ_CHUNK_BYTES = 256 * 1024;
/** Small usage-only lines must not turn a byte-sized read into an unbounded synchronous transaction. */
const MAX_BATCH_LINES = 128;
/** Longer than one request takes; an abandoned conversation's database is not polled past it. */
const OPEN_TURN_MS = 30 * 60_000;
/** Identity-aware checkpoints; unchanged legacy files adopt identity without replay. */
const CHECKPOINT_VERSION = 2;
/** First Antigravity model line read before agy's database finished its step: offset, prior context, database stamp. Re-read when the stamp changes. */
export interface Recheck { offset: number; context: LogContext; conversation: string | null }
/** `conversation`: stamp of agy's conversation database last read. `open`: an Antigravity log whose last line expects a response.
 * `refill`: how far it was read before a migration rewound it. */
export interface Checkpoint { size: number; mtime: number; offset: number; context: LogContext; birthtime: number; dev: string; ino: string; anchor: string; complete?: boolean; version?: number; conversation?: string | null; recheck?: Recheck; open?: boolean; refill?: Pick<Checkpoint, 'offset' | 'anchor' | 'conversation'> }
/** `refill`: read from a log's already imported part, so it only fills in a request still known. */
export type ImportedEvent = ActivityEvent & { refill?: boolean };
export interface ImportSink {
  checkpoint(file: string): string | undefined;
  /** False means only the checkpoint changed; void preserves sinks without accounting feedback. */
  importBatch(file: string, state: string, events: ImportedEvent[]): boolean | void;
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

function savedCheckpoint(file: string | null, sink: ImportSink): Checkpoint | undefined {
  const saved = file && sink.checkpoint(clientLogKey(file));
  return saved ? JSON.parse(saved) as Checkpoint : undefined;
}

/** The checkpoint of the most recent read, or of two at one time the one further along; the first of equals. */
const latest = (checkpoints: (Checkpoint | undefined)[]): Checkpoint | undefined =>
  checkpoints.reduce((a, b) => b && (!a || b.mtime > a.mtime || (b.mtime === a.mtime && b.offset > a.offset)) ? b : a, undefined);

/** Codex compresses a finished rollout in place; its archive resumes from the plain log's checkpoint. Like plain-log resumes, only the 256-byte anchor is verified. */
function plainPredecessor(file: string, sink: ImportSink): Checkpoint | undefined {
  const plain = file.slice(0, -ARCHIVE_SUFFIX.length);
  return latest([savedCheckpoint(plain, sink), savedCheckpoint(codexMovedPath(plain), sink)]
    .filter((cp) => cp?.version === CHECKPOINT_VERSION && cp.anchor));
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
  const archived = file.endsWith(ARCHIVE_SUFFIX);
  const movedPath = codexMovedPath(file);
  const adoptLegacy = (cp: Checkpoint | undefined): Checkpoint | undefined => {
    if (!cp || cp.version === CHECKPOINT_VERSION) return cp;
    return cp.size === info.size && cp.mtime === info.mtimeMs ? { ...cp, version: CHECKPOINT_VERSION, birthtime: info.birthtimeMs, ...identity } : undefined;
  };
  const saved = savedCheckpoint(file, sink);
  const own = adoptLegacy(saved);
  if (own && own !== saved) sink.importBatch(key, JSON.stringify(own), []);
  // Some network filesystems expose no stable identity. Metadata and anchors remain authoritative there.
  const hasIdentity = (dev: string, ino: string) => !!dev && !!ino && dev !== '0' && ino !== '0';
  const valid = (cp: Checkpoint | undefined): boolean => {
    if (!cp) return false;
    const replaced = hasIdentity(cp.dev, cp.ino) && hasIdentity(identity.dev, identity.ino)
      && (cp.dev !== identity.dev || cp.ino !== identity.ino);
    // Codex touches a rollout it unarchives, so there a new mtime alone doesn't mean a rewrite.
    const rewritten = info.mtimeMs !== cp.mtime && (info.size === cp.size ? !movedPath : archived);
    return !(replaced || rewritten || info.size < cp.size || info.mtimeMs < cp.mtime || info.birthtimeMs !== cp.birthtime);
  };
  const cp = latest([own, adoptLegacy(savedCheckpoint(movedPath, sink))].filter(valid));
  return { key, archived, cp, info, identity };
}

/** The up to CHECKPOINT_ANCHOR_BYTES bytes before `offset`. */
async function bytesBefore(handle: Awaited<ReturnType<typeof open>>, offset: number): Promise<Buffer> {
  const tail = Buffer.alloc(Math.min(CHECKPOINT_ANCHOR_BYTES, offset));
  await handle.read(tail, 0, tail.length, offset - tail.length);
  return tail;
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

/** An Antigravity log whose existing conversation database, which the watcher doesn't see, may still add to it; scans re-check it each poll. */
export async function awaitingConversation(file: string, sink: ImportSink): Promise<boolean> {
  const saved = sink.checkpoint(clientLogKey(file));
  if (!saved) return false;
  const { recheck, open: openTurn, mtime } = JSON.parse(saved) as Checkpoint;
  if (!recheck && !(openTurn && Date.now() - mtime < OPEN_TURN_MS)) return false;
  try { await stat(file); } catch (e) { if (missing(e)) return false; throw e; }
  return !!(await conversationStamp(file, 'antigravity'));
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
    // The rewound checkpoint's own anchor covers no bytes, so the earlier read's is verified here.
    if (predecessor?.refill) await verifyArchivePrefix(file, predecessor.refill.offset, predecessor.refill.anchor);
    let refill = cp?.refill;
    let anchorTail: Buffer = Buffer.alloc(0);
    if (!archived) {
      handle = await open(file, 'r');
      if (cp) {
        const tail = await bytesBefore(handle, cp.offset);
        if (cp.anchor === hash('sha256', tail)) anchorTail = tail;
        else cp = undefined;
      }
      if (refill && hash('sha256', await bytesBefore(handle, refill.offset)) !== refill.anchor) refill = undefined;
    }
    const conversationState = await conversationStamp(file, provider);
    const conversationDb = provider === 'antigravity' ? antigravityConversationDbPath(file) : null;
    const conversation = conversationDb && conversationState ? await readAntigravityConversation(conversationDb) : null;
    // Lines read before the database held their steps are read again once it has changed and can be read.
    const recheck = cp?.recheck && conversation && conversationState !== cp.recheck.conversation ? cp.recheck : undefined;
    if (recheck && handle) anchorTail = await bytesBefore(handle, recheck.offset);
    const context: LogContext = recheck ? structuredClone(recheck.context) : cp?.context ?? {};
    /** The first line awaiting the database; a read that starts at the checkpoint keeps the saved one, which precedes it. */
    let awaiting: Recheck | undefined = recheck ? undefined : cp?.recheck;
    let openTurn = cp?.open;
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
    /** Logs record the working folder; requests store its project, resolved while the worktree still exists. */
    const parseRecord = (r: NonNullable<ReturnType<typeof parseLogRecord>>): ActivityEvent | null => {
      const e = parseClientRecord(r, provider, context, conversation);
      if (e?.workspace) e.workspace = projectWorkspace(e.workspace);
      return e;
    };
    // Steps only the database holds join the batch that completes the transcript, after every transcript line.
    const conversationEvents = (): ImportedEvent[] => {
      const events: ImportedEvent[] = conversation ? conversationOnlyRecords(conversation, context, parseRecord) : [];
      if (refill && conversationState === refill.conversation) for (const e of events) e.refill = true;
      return events;
    };
    const finishedConversation = conversationState === undefined ? {} : { conversation: conversationState };
    let offset = recheck?.offset ?? cp?.offset ?? 0;
    let position = offset;
    let pending = Buffer.alloc(0);
    let changed = false;
    const checkpointState = (complete: boolean): Checkpoint => ({ version: CHECKPOINT_VERSION, size: info.size, mtime: info.mtimeMs, offset, context,
      birthtime: info.birthtimeMs, ...identity, anchor: archived ? '' : hash('sha256', anchorTail),
      ...(awaiting ? { recheck: awaiting } : {}), ...(openTurn ? { open: openTurn } : {}), ...(complete ? { complete, ...finishedConversation } : {}), ...(refill ? { refill } : {}) });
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
          const events: ImportedEvent[] = [];
          for (let at = 0; at < end;) {
            const next = pending.indexOf(10, at);
            const r = parseLogRecord(pending.subarray(at, next).toString('utf8'));
            if (r && !awaiting && provider === 'antigravity' && awaitsConversation(r, conversation)) {
              awaiting = { offset: offset + at, context: structuredClone(context), conversation: conversationState ?? null };
            }
            if (r && provider === 'antigravity') openTurn = expectsResponse(r);
            const e = r && parseRecord(r);
            if (e) events.push(refill && offset + at < refill.offset ? { ...e, refill: true } : e);
            at = next + 1;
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
          const state = checkpointState(complete);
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
      const committed = sink.importBatch(key, JSON.stringify(checkpointState(true)), events);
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
