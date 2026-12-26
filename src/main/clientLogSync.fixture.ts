import { EventEmitter } from 'node:events';
import { vi } from 'vitest';

// These tests cover scans, so no real watcher starts; the watcher tests cover those.
const watch = vi.fn(() => Object.assign(new EventEmitter(), { close: vi.fn() }));
vi.doMock('node:fs', async (original) => ({ ...await original<typeof import('node:fs')>(), watch }));
vi.doMock('./nativeClientLogWatcher', async (original) => ({
  ...await original<typeof import('./nativeClientLogWatcher')>(), loadNativeClientLogEvents: () => null,
}));
vi.doMock('node:fs/promises', { spy: true });
vi.doMock('node:zlib', { spy: true });
vi.doMock('./clientLogParser', { spy: true });

const { mkdtemp, mkdir, writeFile, appendFile, rename, rm, open, readdir, stat, utimes } = await import('node:fs/promises');
const { createZstdDecompress, zstdCompressSync } = await import('node:zlib');
const { parseLogRecord } = await import('./clientLogParser');
const { clientLogFiles, clientLogRoots, importClientFile, startClientLogSync } = await import('./clientLogSync');

export { watch, mkdtemp, mkdir, writeFile, appendFile, rename, rm, open, readdir, stat, utimes, clientLogFiles, clientLogRoots, importClientFile, startClientLogSync, createZstdDecompress, zstdCompressSync, parseLogRecord };
