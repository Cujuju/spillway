import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { acquireHeadlessLock, HeadlessProfileInUseError } from './headlessLock';

let root: string;
let lock: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'spillway-headless-lock-'));
  lock = path.join(root, 'headless.lock');
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it('records the owner, rejects a live PID, and releases the profile on shutdown', () => {
  const release = acquireHeadlessLock(root);
  const [owner] = readdirSync(lock);
  expect(JSON.parse(readFileSync(path.join(lock, owner!), 'utf8'))).toEqual({ pid: process.pid });
  expect(() => acquireHeadlessLock(root)).toThrow(HeadlessProfileInUseError);
  release();
  expect(existsSync(lock)).toBe(false);
});

it('reclaims a stale lock and protects the replacement from the old release callback', () => {
  const releaseStale = acquireHeadlessLock(root);
  const kill = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
    throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
  });
  const release = acquireHeadlessLock(root);
  expect(kill).toHaveBeenCalledExactlyOnceWith(process.pid, 0);
  releaseStale();
  expect(() => acquireHeadlessLock(root)).toThrow(HeadlessProfileInUseError);
  release();
  expect(existsSync(lock)).toBe(false);
});

it('keeps the lock when the owner PID cannot be signalled', () => {
  const release = acquireHeadlessLock(root);
  vi.spyOn(process, 'kill').mockImplementationOnce(() => {
    throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
  });
  expect(() => acquireHeadlessLock(root)).toThrow(HeadlessProfileInUseError);
  release();
});
