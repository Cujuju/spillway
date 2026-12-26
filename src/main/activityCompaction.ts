import { closeSync, existsSync, fsyncSync, openSync, renameSync, rmSync, statfsSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { byteUnits } from '@shared/byteSize';
import type { ActivityCompactionState } from '@shared/ipc';
import { openKeyed, WAL_SIZE_LIMIT_BYTES, type Db } from './activityDb';

/** Marker next to activity.db: compaction runs at the next launch. */
export const COMPACTION_REQUEST_SUFFIX = '.compact-request';
/** The copy being built; deleted at every launch if left behind. */
export const COMPACTION_STAGING_SUFFIX = '.compacting';

export interface DatabaseSpace { pageSize: number; pageCount: number; freePages: number }
export type CompactionOutcome =
  | { state: 'done'; beforeBytes: number; afterBytes: number }
  | { state: 'skipped'; reason: string }
  | { state: 'failed'; error: string };

export function compactionState(outcome: CompactionOutcome | { state: 'compacting'; total: number }): ActivityCompactionState {
  const state = { state: outcome.state, done: 0, total: 0, beforeBytes: 0, afterBytes: 0, message: null };
  switch (outcome.state) {
    case 'compacting': return { ...state, total: outcome.total };
    case 'done': return { ...state, beforeBytes: outcome.beforeBytes, afterBytes: outcome.afterBytes };
    case 'skipped': return { ...state, message: outcome.reason };
    case 'failed': return { ...state, message: outcome.error };
  }
}

const SIZE_DECIMALS = 1;
export function formatSize(bytes: number): string {
  const [value, unit] = byteUnits(bytes);
  return `${value.toFixed(SIZE_DECIMALS)} ${unit}`;
}

export function compactionSpaceWarning(required: number, available: number): string {
  return `Compaction needs ${formatSize(required)} of free disk space. Only ${formatSize(available)} is available.`;
}

export function databaseSpace(db: Db): DatabaseSpace {
  return {
    pageSize: Number(db.pragma('page_size', { simple: true })),
    pageCount: Number(db.pragma('page_count', { simple: true })),
    freePages: Number(db.pragma('freelist_count', { simple: true })),
  };
}

const liveBytes = (space: DatabaseSpace) => (space.pageCount - space.freePages) * space.pageSize;

export function compactionRequiredFreeBytes(space: DatabaseSpace): number {
  return liveBytes(space) + WAL_SIZE_LIMIT_BYTES;
}

export function requestCompaction(file: string): void {
  const marker = file + COMPACTION_REQUEST_SUFFIX;
  const temporary = `${marker}.tmp`;
  writeFileSync(temporary, '', { mode: 0o600, flush: true });
  renameSync(temporary, marker);
}

function diskFreeBytes(directory: string): number {
  const { bavail, bsize } = statfsSync(directory);
  return bavail * bsize;
}

function removeStaging(staging: string): void {
  rmSync(staging, { force: true });
  rmSync(`${staging}-journal`, { force: true });
}

function sync(file: string, mode: 'r' | 'r+'): void {
  const fd = openSync(file, mode);
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

/** Runs before the writer opens the log. An interrupted copy leaves the source in place and no request to retry. */
export function compactIfRequested(file: string, hexKey: string, hooks: {
  started(totalBytes: number): void;
  freeBytes?: (directory: string) => number;
}): CompactionOutcome | null {
  const staging = file + COMPACTION_STAGING_SUFFIX;
  const marker = file + COMPACTION_REQUEST_SUFFIX;
  const directory = path.dirname(file);
  let beforeBytes: number;
  let afterBytes: number;
  try {
    removeStaging(staging);
    if (!existsSync(marker) || !existsSync(file)) return null;
    unlinkSync(marker);

    const source = openKeyed(file, hexKey);
    try {
      source.pragma('wal_checkpoint(TRUNCATE)');
      const space = databaseSpace(source);
      if (!space.freePages) return { state: 'skipped', reason: 'No free pages to reclaim.' };
      const required = compactionRequiredFreeBytes(space);
      const available = (hooks.freeBytes ?? diskFreeBytes)(directory);
      if (available < required) {
        return { state: 'skipped', reason: compactionSpaceWarning(required, available) };
      }
      beforeBytes = statSync(file).size;
      hooks.started(liveBytes(space));
      source.exec(`VACUUM INTO '${staging.replaceAll("'", "''")}'`);
    } finally { source.close(); }

    const wal = statSync(`${file}-wal`, { throwIfNoEntry: false });
    if (wal && wal.size > 0) throw new Error('The activity database still has a nonempty WAL.');

    const copy = openKeyed(staging, hexKey);
    try {
      const result = copy.pragma('quick_check', { simple: true });
      if (result !== 'ok') throw new Error(`Compacted database failed quick_check: ${String(result)}`);
    } finally { copy.close(); }
    sync(staging, 'r+');
    afterBytes = statSync(staging).size;
    renameSync(staging, file);
  } catch (error) {
    try { removeStaging(staging); }
    catch (cleanupError) { console.error('[activity] compaction cleanup failed:', cleanupError); }
    return { state: 'failed', error: error instanceof Error ? error.message : String(error) };
  }

  // The rename has committed even if syncing the directory fails.
  if (process.platform !== 'win32') {
    try { sync(directory, 'r'); }
    catch (error) { console.error('[activity] could not sync directory after compaction:', error); }
  }
  return { state: 'done', beforeBytes, afterBytes };
}
