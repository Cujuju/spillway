import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { acquireHeadlessLock, HeadlessProfileInUseError } from './headlessLock';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

const { readFileSync: readActualFile } = await vi.importActual<typeof import('node:fs')>('node:fs');
const OTHER_PID = process.pid + 1;
const START_TIME = '12345';
const STALE_START_TIME = '12344';

function mockProcessStartTime(pid: number, startTime: string | null = START_TIME): void {
  vi.mocked(readFileSync).mockImplementation((file, options) => {
    if (file !== `/proc/${pid}/stat`) return readActualFile(file, options);
    if (startTime === null) throw Object.assign(new Error('No proc stat'), { code: 'ENOENT' });
    return `${pid} (spillway ) worker) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${startTime} 0\n`;
  });
}

let root: string;
let lock: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'spillway-headless-lock-'));
  lock = path.join(root, 'headless.lock');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(readFileSync).mockReset();
  rmSync(root, { recursive: true, force: true });
});

function writeOwner(pid: number, startTime?: string): string {
  mkdirSync(lock);
  const file = path.join(lock, 'previous-owner.json');
  writeFileSync(file, JSON.stringify({ pid, startTime }));
  return file;
}

it('records the owner, rejects a second acquisition, and safely releases the profile', () => {
  mockProcessStartTime(process.pid);
  const release = acquireHeadlessLock(root);
  const [owner] = readdirSync(lock);
  expect(JSON.parse(readFileSync(path.join(lock, owner!), 'utf8'))).toEqual({ pid: process.pid, startTime: START_TIME });
  expect(() => acquireHeadlessLock(root)).toThrow(HeadlessProfileInUseError);
  release();
  const releaseNext = acquireHeadlessLock(root);
  release();
  expect(() => acquireHeadlessLock(root)).toThrow(HeadlessProfileInUseError);
  releaseNext();
  expect(existsSync(lock)).toBe(false);
});

it('reclaims a same-PID lock left by a previous daemon', () => {
  const previousOwner = writeOwner(process.pid, START_TIME);
  const kill = vi.spyOn(process, 'kill');
  const release = acquireHeadlessLock(root);
  expect(kill).not.toHaveBeenCalled();
  expect(existsSync(previousOwner)).toBe(false);
  expect(() => acquireHeadlessLock(root)).toThrow(HeadlessProfileInUseError);
  release();
});

it('reclaims a lock after its live PID is reused', () => {
  const previousOwner = writeOwner(OTHER_PID, STALE_START_TIME);
  mockProcessStartTime(OTHER_PID);
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const release = acquireHeadlessLock(root);
  expect(kill).toHaveBeenCalledExactlyOnceWith(OTHER_PID, 0);
  expect(existsSync(previousOwner)).toBe(false);
  release();
});

it('keeps a lock when the live PID and start time match', () => {
  const previousOwner = writeOwner(OTHER_PID, START_TIME);
  mockProcessStartTime(OTHER_PID);
  vi.spyOn(process, 'kill').mockReturnValue(true);
  expect(() => acquireHeadlessLock(root)).toThrow(HeadlessProfileInUseError);
  expect(existsSync(previousOwner)).toBe(true);
});

it('reclaims a legacy lock when its owner PID has exited', () => {
  const previousOwner = writeOwner(OTHER_PID);
  const kill = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
    throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
  });
  const release = acquireHeadlessLock(root);
  expect(kill).toHaveBeenCalledExactlyOnceWith(OTHER_PID, 0);
  expect(existsSync(previousOwner)).toBe(false);
  release();
  expect(existsSync(lock)).toBe(false);
});

it.each([undefined, START_TIME])('keeps an unsignalable owner with start time %s when its identity is unavailable', (startTime) => {
  const previousOwner = writeOwner(OTHER_PID, startTime);
  mockProcessStartTime(OTHER_PID, null);
  vi.spyOn(process, 'kill').mockImplementationOnce(() => {
    throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
  });
  expect(() => acquireHeadlessLock(root)).toThrow(HeadlessProfileInUseError);
  expect(existsSync(previousOwner)).toBe(true);
});
