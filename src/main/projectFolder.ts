import Database from 'better-sqlite3-multiple-ciphers';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { clientLogKey, t3StateDb } from './clientLogPaths';

/** New threads and worktrees appear while the app runs, so resolved folders are kept at most this long. */
const FOLDERS_REFRESH_MS = 30_000;
/** T3 Code's own database (internal schema, read-only): each thread's worktree and its project's folder. Rows outlive deleted worktrees. */
const T3_WORKTREES_SQL = `
SELECT DISTINCT json_extract(t.payload_json, '$.worktreePath') AS worktree, p.workspace_root AS project
FROM orchestration_v2_projection_threads t
JOIN projection_projects p ON p.project_id = t.project_id
WHERE worktree IS NOT NULL`;
/** A linked worktree's `.git` file: "gitdir: <repository>/.git/worktrees/<name>". */
const LINKED_WORKTREE = /^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/][^\\/]+\s*$/;
const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/;

function readT3Worktrees(): Map<string, string> {
  const file = t3StateDb();
  const projects = new Map<string, string>();
  if (!existsSync(file)) return projects;
  try {
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try {
      for (const r of db.prepare(T3_WORKTREES_SQL).all() as { worktree: string; project: string }[]) projects.set(clientLogKey(r.worktree), r.project);
    } finally {
      db.close();
    }
  } catch (err) {
    // T3 Code may change its schema; git still resolves worktrees that exist.
    console.warn('[activity] T3 Code worktrees unreadable:', err instanceof Error ? err.message : err);
  }
  return projects;
}

/** The first non-null answer for `folder` or its nearest parent. */
function nearest(folder: string, find: (dir: string) => string | null): string | null {
  for (let dir = folder; ; dir = path.dirname(dir)) {
    const found = find(dir);
    if (found !== null) return found;
    if (path.dirname(dir) === dir) return null;
  }
}

/** The repository `dir` is the top of, following a linked worktree to its main checkout; null when it is not one. */
function repositoryAt(dir: string): string | null {
  const git = path.join(dir, '.git');
  const info = statSync(git, { throwIfNoEntry: false });
  if (!info) return null;
  if (info.isDirectory()) return dir;
  const repository = LINKED_WORKTREE.exec(readFileSync(git, 'utf8'))?.[1];
  return repository ? path.resolve(dir, repository) : dir;
}

let worktrees = new Map<string, string>();
let resolved = new Map<string, string>();
let readAt = 0;

/** The project a working folder belongs to: T3 Code's record first, since it covers deleted worktrees, then git, else the folder. */
function projectFolder(folder: string): string {
  if (Date.now() - readAt >= FOLDERS_REFRESH_MS) {
    readAt = Date.now();
    worktrees = readT3Worktrees();
    resolved = new Map();
  }
  let project = resolved.get(folder);
  if (project === undefined) {
    try {
      project = nearest(folder, (dir) => worktrees.get(clientLogKey(dir)) ?? null) ?? nearest(folder, repositoryAt) ?? folder;
    } catch {
      // An unreadable folder still names itself.
      project = folder;
    }
    resolved.set(folder, project);
  }
  return project;
}

/** A logged working folder (a path or file URI) as its project's folder URI; other URIs stay as logged. */
export function projectWorkspace(logged: string): string {
  let folder = logged;
  if (!path.isAbsolute(logged) && !WINDOWS_PATH.test(logged)) {
    try { folder = fileURLToPath(logged); } catch { return logged; }
  }
  const project = projectFolder(folder);
  return pathToFileURL(project, { windows: WINDOWS_PATH.test(project) }).href;
}
