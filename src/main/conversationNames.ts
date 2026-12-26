import Database from 'better-sqlite3-multiple-ciphers';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { clientHomes } from './clientHomes';
import { antigravitySummaryDbs, t3StateDb } from './clientLogPaths';

/** Titles change after a conversation starts (T3 Code renames threads), so title lists are reread at most this often. */
const TITLE_LIST_REFRESH_MS = 30_000;
/** Bounds one renderer request; a day of requests holds far fewer conversations. */
export const MAX_IDS_PER_CALL = 1000;
/** Proxy session IDs: "<client>:<native id>", plus ":agent:<id>" for subagents (docs/desktop-api.md in the fork). */
const SESSION_ID = /^(claude|codex|agy):(.+?)(?::agent:.+)?$/;
/** Claude Code names transcripts by session UUID; checked before it becomes part of a path. */
const CLAUDE_SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Each T3 Code thread's provider session and its title. */
const T3_TITLES_SQL = `
SELECT json_extract(p.payload_json, '$.nativeThreadRef.nativeId') AS native, t.title AS title
FROM orchestration_v2_projection_provider_threads p
JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
WHERE native IS NOT NULL AND t.title IS NOT NULL AND t.title <> ''`;
/** A thread's provider threads (several after a provider switch), each with its client's own conversation ID. */
const T3_THREAD_SESSIONS_SQL = `
SELECT thread_id AS thread, driver, json_extract(payload_json, '$.nativeThreadRef.nativeId') AS native
FROM orchestration_v2_projection_provider_threads WHERE thread_id IN (SELECT value FROM json_each(?)) AND native IS NOT NULL`;
/** T3 Code driver → proxy session prefix; verified against recorded sessions for each (#293). */
const T3_DRIVER_CLIENT: Record<string, string> = { codex: 'codex', claudeAgent: 'claude', antigravity: 'agy' };

/** Activity session IDs (`<client>:<native id>`) of T3 Code threads; a thread absent from T3 Code's records maps to []. */
export function t3ThreadSessions(threadIds: readonly string[]): Map<string, string[]> {
  const out = new Map(threadIds.map((id) => [id, [] as string[]]));
  const file = t3StateDb();
  if (!threadIds.length || !existsSync(file)) return out;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    for (const r of db.prepare(T3_THREAD_SESSIONS_SQL).all(JSON.stringify(threadIds)) as { thread: string; driver: string; native: string }[]) {
      const client = T3_DRIVER_CLIENT[r.driver];
      if (client) out.get(r.thread)?.push(`${client}:${r.native}`);
    }
  } finally {
    db.close();
  }
  return out;
}

/** Codex's thread database (internal schema, read-only); its index file only lists renamed threads. */
const CODEX_STATE_DB_NAME = 'state_5.sqlite';
/** A thread's name the user set, else the title Codex gave it. */
const CODEX_TITLES_SQL = `
SELECT id AS native, coalesce(nullif(name, ''), title) AS title FROM threads
WHERE coalesce(nullif(name, ''), title) <> ''`;
/** Antigravity CLI/IDE conversation summaries (internal schema, read-only). */
const ANTIGRAVITY_TITLES_SQL = `
SELECT conversation_id AS native, title FROM conversation_summaries
WHERE title IS NOT NULL AND title <> ''`;

/** The client's own conversation ID inside a proxy session ID; null for clients without names. */
export function nativeConversationId(sessionId: string): { client: 'claude' | 'codex' | 'agy'; id: string } | null {
  const m = SESSION_ID.exec(sessionId);
  return m ? { client: m[1] as 'claude' | 'codex' | 'agy', id: m[2]! } : null;
}

/** A Claude Code transcript's title: one the user set wins over the generated one; the last of each counts. */
export function claudeTranscriptTitle(text: string): string | null {
  let custom: string | null = null;
  let generated: string | null = null;
  for (const line of text.split('\n')) {
    if (!line.includes('-title"')) continue;
    try {
      const r = JSON.parse(line) as { type?: unknown; customTitle?: unknown; aiTitle?: unknown };
      if (r.type === 'custom-title' && typeof r.customTitle === 'string' && r.customTitle) custom = r.customTitle;
      if (r.type === 'ai-title' && typeof r.aiTitle === 'string' && r.aiTitle) generated = r.aiTitle;
    } catch {
      // A line cut off mid-write.
    }
  }
  return custom ?? generated;
}

/** Codex's session index: one JSON line per rename, the last per thread wins. */
export function codexIndexTitles(text: string): Map<string, string> {
  const titles = new Map<string, string>();
  for (const line of text.split('\n')) {
    try {
      const r = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
      if (typeof r.id === 'string' && typeof r.thread_name === 'string' && r.thread_name) titles.set(r.id, r.thread_name);
    } catch {
      // Blank or cut-off line.
    }
  }
  return titles;
}

/** Titles by client conversation ID from another app's database; `sql` selects `native` and `title`. */
function readDbTitles(file: string, sql: string, client: string): Map<string, string> {
  const titles = new Map<string, string>();
  if (!existsSync(file)) return titles;
  try {
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try {
      for (const r of db.prepare(sql).all() as { native: string; title: string }[]) titles.set(r.native, r.title);
    } finally {
      db.close();
    }
  } catch (err) {
    // Clients may change their schema; names are optional.
    console.warn(`[conversations] ${client} titles unreadable:`, err instanceof Error ? err.message : err);
  }
  return titles;
}

/** Paths of the transcripts in Claude Code's project folders, by name; the first folder holding a name wins. */
export async function readClaudeFiles(purpose: 'titles' | 'evaluation'): Promise<Map<string, string>> {
  const projects = path.join(clientHomes().claude, 'projects');
  const files = new Map<string, string>();
  for (const entry of await readdir(projects, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() && !(purpose === 'titles' && entry.isSymbolicLink())) continue;
    const dir = entry.name;
    for (const file of await readdir(path.join(projects, dir), { withFileTypes: true }).catch(() => [])) {
      if (!file.isFile() && !(purpose === 'titles' && file.isSymbolicLink())) continue;
      const name = file.name;
      if ((name.endsWith('.jsonl') || (purpose === 'evaluation' && name.endsWith('.jsonl.zst'))) && !files.has(name)) files.set(name, path.join(projects, dir, name));
    }
  }
  return files;
}

/** Names for proxy session IDs from the clients' own records: T3 Code thread titles, then Codex (index, then database) and Claude Code. */
class ConversationNames {
  private titles = new Map<string, string>();
  private titlesReadAt = 0;
  /** Claude Code transcript titles by file, valid while the file's mtime holds. */
  private transcripts = new Map<string, { mtimeMs: number; title: string | null }>();
  /** Every Claude Code project's files by name, so an ID without a transcript costs no file access. */
  private claudeFiles = new Map<string, string>();
  private claudeFilesReadAt = 0;

  /** `signal` ends the lookup between sessions; an aborted call returns the names found so far. */
  async names(sessionIds: unknown, signal?: AbortSignal): Promise<Record<string, string>> {
    if (!Array.isArray(sessionIds)) return {};
    const ids = sessionIds.filter((x): x is string => typeof x === 'string').slice(0, MAX_IDS_PER_CALL);
    await this.refreshTitles();
    const out: Record<string, string> = {};
    for (const sessionId of ids) {
      if (signal?.aborted) break;
      const native = nativeConversationId(sessionId);
      if (!native) continue;
      const title = this.titles.get(native.id) ?? (native.client === 'claude' ? await this.claudeTitle(native.id) : null);
      if (title) out[sessionId] = title;
    }
    return out;
  }

  private async refreshTitles(): Promise<void> {
    if (Date.now() - this.titlesReadAt < TITLE_LIST_REFRESH_MS) return;
    this.titlesReadAt = Date.now();
    const codexHome = clientHomes().codex;
    const index = path.join(codexHome, 'session_index.jsonl');
    const renamed = existsSync(index) ? codexIndexTitles(await readFile(index, 'utf8').catch(() => '')) : new Map<string, string>();
    const codex = readDbTitles(path.join(codexHome, CODEX_STATE_DB_NAME), CODEX_TITLES_SQL, 'Codex');
    const agy = new Map<string, string>();
    for (const dbFile of antigravitySummaryDbs()) {
      for (const [id, title] of readDbTitles(dbFile, ANTIGRAVITY_TITLES_SQL, 'Antigravity')) agy.set(id, title);
    }
    // Later sources win: renames over Codex's titles, and T3 Code titles, which the user sees, over all.
    this.titles = new Map([...agy, ...codex, ...renamed, ...readDbTitles(t3StateDb(), T3_TITLES_SQL, 'T3 Code')]);
  }

  private async claudeTitle(sessionUuid: string): Promise<string | null> {
    if (!CLAUDE_SESSION_UUID.test(sessionUuid)) return null;
    if (Date.now() - this.claudeFilesReadAt >= TITLE_LIST_REFRESH_MS) {
      this.claudeFilesReadAt = Date.now();
      this.claudeFiles = await readClaudeFiles('titles');
    }
    const file = this.claudeFiles.get(`${sessionUuid}.jsonl`);
    const info = file && await stat(file).catch(() => null);
    if (!info) return null;
    const cached = this.transcripts.get(file);
    if (cached?.mtimeMs === info.mtimeMs) return cached.title;
    const title = claudeTranscriptTitle(await readFile(file, 'utf8').catch(() => ''));
    this.transcripts.set(file, { mtimeMs: info.mtimeMs, title });
    return title;
  }
}

export const conversationNames = new ConversationNames();
