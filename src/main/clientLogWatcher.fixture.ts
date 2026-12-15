import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import type { NativeClientLogEvents } from './nativeClientLogWatcher';
import type { ActivityImportState } from '@shared/ipc';

vi.doMock('node:fs', async (original) => ({ ...await original<typeof import('node:fs')>(), watch: vi.fn() }));
vi.doMock('node:fs/promises', { spy: true });
vi.doMock('./nativeClientLogWatcher', async (original) => ({
  ...await original<typeof import('./nativeClientLogWatcher')>(), loadNativeClientLogEvents: vi.fn(async () => null),
}));

const { watch, existsSync } = await import('node:fs');
const { mkdtemp, mkdir, writeFile, appendFile, rm, stat, readdir, utimes, rename } = await import('node:fs/promises');
const { loadNativeClientLogEvents } = await import('./nativeClientLogWatcher');
const { CLIENT_LOG_POLL_MS, CLIENT_LOG_RECONCILE_MS, CLIENT_LOG_RECONCILE_DEBOUNCE_MS, clientLogRoots, startClientLogSync, importClientFile } = await import('./clientLogSync');
const { ClientLogWatcher, CLIENT_LOG_WATCH_RETRY_MS } = await import('./clientLogWatcher');
const { ActivityLog } = await import('./activityStore');

const nativeHandles: { dir: string; emit: (file: string, flags: number) => void; failed: (e: Error) => void; stop: ReturnType<typeof vi.fn> }[] = [];
const native: NativeClientLogEvents = {
  constants: { MustScanSubDirs: 1, UserDropped: 2, KernelDropped: 4, EventIdsWrapped: 8, RootChanged: 32,
    Mount: 64, Unmount: 128, ItemCreated: 256, ItemRemoved: 512, ItemRenamed: 2048, ItemIsDir: 131072 },
  watch: async (dir, emit, failed) => {
    const stop = vi.fn(() => Promise.resolve());
    nativeHandles.push({ dir, emit, failed, stop });
    return stop;
  },
};
const handles: { dir: string; recursive: boolean; emit: (event: string, filename: string | null) => void; handle: EventEmitter & { close: ReturnType<typeof vi.fn> } }[] = [];
let dir: string;
let log: InstanceType<typeof ActivityLog>;
let stop: (() => Promise<void>) | undefined;
const line = (id: string, tokens = 1) => JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), sessionId: 's',
  message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: tokens } } }) + '\n';
let idle: (() => void) | undefined;
let nextIdle: Promise<void>;
const progress = vi.fn((p: ActivityImportState) => { if (p.state === 'idle') idle?.(); });
function waitIdle() { nextIdle = new Promise<void>((resolve) => { idle = resolve; }); return nextIdle; }
const changed = vi.fn();
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(new Date('2026-10-30T12:00:00Z'));
  handles.length = 0;
  nativeHandles.length = 0;
  vi.mocked(loadNativeClientLogEvents).mockResolvedValue(null);
  changed.mockClear(); progress.mockClear();
  vi.mocked(watch).mockImplementation(((root: string, options: unknown, listener?: (event: string, filename: string | null) => void) => {
    if (!existsSync(root)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    const handle = Object.assign(new EventEmitter(), { close: vi.fn() });
    handles.push({ dir: root, recursive: typeof options !== 'function', emit: typeof options === 'function' ? options : listener, handle } as typeof handles[number]);
    return handle;
  }) as unknown as typeof watch);
  dir = await mkdtemp(path.join(tmpdir(), 'spillway-watch-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', dir); vi.stubEnv('CODEX_HOME', path.join(dir, 'codex'));
  vi.stubEnv('T3_USERDATA_DIR', path.join(dir, 't3')); vi.stubEnv('GEMINI_HOME', path.join(dir, 'gemini'));
  await mkdir(path.join(dir, 'projects', 'old', 'subagents'), { recursive: true });
  await mkdir(path.join(dir, 'codex', 'sessions'), { recursive: true });
  await mkdir(path.join(dir, 't3', 'providers', 'antigravity'), { recursive: true });
  await mkdir(path.join(dir, 'gemini', 'antigravity-cli', 'brain'), { recursive: true });
  await mkdir(path.join(dir, 'gemini', 'antigravity', 'brain'), { recursive: true });
  log = new ActivityLog({ activityDb: path.join(dir, 'activity.db'), legacyActivityDir: path.join(dir, 'legacy'), databaseKey: 'ab'.repeat(32), retentionDays: 30 });
});
afterEach(async () => {
  await stop?.(); stop = undefined;
  log.close(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});
const file = () => path.join(dir, 'projects', 'old', 'subagents', 'old.jsonl');
async function start() { const done = waitIdle(); stop = startClientLogSync(log, changed, progress); await done; }
async function poll() { const done = waitIdle(); await vi.advanceTimersByTimeAsync(CLIENT_LOG_POLL_MS); await done; }
function nativeRoot() { return nativeHandles[0]!; }
function root() { return handles.findLast((h) => h.dir === path.join(dir, 'projects') && h.recursive)!; }

function onPlatform(platform: NodeJS.Platform) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  return () => Object.defineProperty(process, 'platform', original);
}

export { nativeHandles, native, handles, dir, log, stop, line, progress, waitIdle, changed, file, start, poll, nativeRoot, root, onPlatform, watch, mkdir, writeFile, appendFile, rm, stat, readdir, utimes, rename, CLIENT_LOG_POLL_MS, CLIENT_LOG_RECONCILE_MS, CLIENT_LOG_RECONCILE_DEBOUNCE_MS, clientLogRoots, importClientFile, ClientLogWatcher, CLIENT_LOG_WATCH_RETRY_MS, loadNativeClientLogEvents };
