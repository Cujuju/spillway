import { vi } from 'vitest';

vi.doMock('node:fs/promises', { spy: true });
vi.doMock('node:zlib', { spy: true });
vi.doMock('./clientLogParser', { spy: true });

const { mkdtemp, mkdir, writeFile, appendFile, rename, rm, open, readdir, stat, utimes } = await import('node:fs/promises');
const { createZstdDecompress, zstdCompressSync } = await import('node:zlib');
const { parseClientLine } = await import('./clientLogParser');
const { clientLogFiles, clientLogRoots, importClientFile, startClientLogSync } = await import('./clientLogSync');

export { mkdtemp, mkdir, writeFile, appendFile, rename, rm, open, readdir, stat, utimes, clientLogFiles, clientLogRoots, importClientFile, startClientLogSync, createZstdDecompress, zstdCompressSync, parseClientLine };
