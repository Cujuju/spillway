import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const LOCK_NAME = 'headless.lock';
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const PROC_STAT_START_TIME_INDEX = 22 - 3; // The suffix after comm starts at field 3.
const heldLocks = new Map<string, string>();

export class HeadlessProfileInUseError extends Error {
  constructor(pid: number) {
    super(`Headless profile is in use by process ${pid}. Stop the running daemon before starting another or rotating the token.`);
  }
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function removeEmptyLock(lock: string): void {
  try {
    rmdirSync(lock);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errorCode(error) ?? '')) throw error;
  }
}

function removeOwner(lock: string, owner: string): void {
  try {
    unlinkSync(path.join(lock, owner));
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  removeEmptyLock(lock);
}

function readProcessStartTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const commEnd = stat.lastIndexOf(')');
    if (commEnd === -1) return null;
    const startTime = stat.slice(commEnd + 1).trimStart().split(/\s+/)[PROC_STAT_START_TIME_INDEX];
    return startTime && /^\d+$/.test(startTime) ? startTime : null;
  } catch {
    return null;
  }
}

function isOwnerAlive(pid: number, startTime: unknown): boolean {
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (errorCode(error) === 'ESRCH') return false;
    if (errorCode(error) !== 'EPERM') throw error;
  }
  if (typeof startTime !== 'string') return true;
  const currentStartTime = readProcessStartTime(pid);
  return currentStartTime === null || currentStartTime === startTime;
}

function reclaimLock(lock: string): void {
  let owner: string | undefined;
  let record: string;
  try {
    const owners = readdirSync(lock);
    if (owners.length === 0) return removeEmptyLock(lock);
    if (owners.length !== 1) throw new Error(`Invalid headless profile lock at ${lock}`);
    owner = owners[0]!;
    record = readFileSync(path.join(lock, owner), 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }

  const { pid, startTime } = (JSON.parse(record) as { pid?: unknown; startTime?: unknown } | null) ?? {};
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(`Invalid headless profile lock at ${lock}`);
  }
  if (isOwnerAlive(pid, startTime)) throw new HeadlessProfileInUseError(pid);
  removeOwner(lock, owner);
}

/** Publishes a populated directory atomically. Unique owner files prevent removal of a replacement lock. */
export function acquireHeadlessLock(root: string): () => void {
  mkdirSync(root, { recursive: true, mode: PRIVATE_DIR_MODE });
  const profile = realpathSync.native(root);
  const lock = path.join(profile, LOCK_NAME);
  const pid = process.pid;
  if (heldLocks.has(lock)) throw new HeadlessProfileInUseError(pid);
  const staged = mkdtempSync(path.join(profile, `.${LOCK_NAME}-`));
  const owner = `${path.basename(staged)}.json`;
  try {
    const startTime = readProcessStartTime(pid);
    writeFileSync(path.join(staged, owner), JSON.stringify({ pid, startTime }), { mode: PRIVATE_FILE_MODE });
    for (;;) {
      try {
        renameSync(staged, lock);
        break;
      } catch (error) {
        const code = errorCode(error);
        // Windows also reports EPERM when the destination directory already exists.
        const occupied = code === 'EEXIST' || code === 'ENOTEMPTY'
          || ((code === 'EPERM' || code === 'EACCES') && existsSync(lock));
        if (!occupied) throw error;
      }
      reclaimLock(lock);
    }
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
  heldLocks.set(lock, owner);
  return () => {
    if (heldLocks.get(lock) !== owner) return;
    removeOwner(lock, owner);
    heldLocks.delete(lock);
  };
}
