import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const LOCK_NAME = 'headless.lock';
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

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

  const pid: unknown = (JSON.parse(record) as { pid?: unknown } | null)?.pid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(`Invalid headless profile lock at ${lock}`);
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (errorCode(error) === 'ESRCH') return removeOwner(lock, owner);
    if (errorCode(error) !== 'EPERM') throw error;
  }
  throw new HeadlessProfileInUseError(pid);
}

/** Publishes a populated directory atomically. Unique owner files prevent removal of a replacement lock. */
export function acquireHeadlessLock(root: string): () => void {
  mkdirSync(root, { recursive: true, mode: PRIVATE_DIR_MODE });
  const lock = path.join(root, LOCK_NAME);
  const staged = mkdtempSync(path.join(root, `.${LOCK_NAME}-`));
  const owner = `${path.basename(staged)}.json`;
  try {
    writeFileSync(path.join(staged, owner), JSON.stringify({ pid: process.pid }), { mode: PRIVATE_FILE_MODE });
    for (;;) {
      try {
        renameSync(staged, lock);
        return () => removeOwner(lock, owner);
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
}
