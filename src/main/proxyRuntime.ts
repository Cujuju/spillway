import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, rmSync } from 'node:fs';
import { chmod, copyFile, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const EXECUTABLE_BITS = 0o755;
const COMPARE_CHUNK_BYTES = 1024 * 1024;

export interface StagedProxyBinary {
  stagedPath: string;
  binaryHash: string;
}

/** Streams `filePath` into SHA-256 so hashing large proxy binaries never blocks the main process. */
export function hashFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', () => resolve(hash.digest('hex')));
  });
}

async function sameContents(a: string, b: string): Promise<boolean> {
  await using fileA = await open(a);
  await using fileB = await open(b);
  const { size } = await fileA.stat();
  if ((await fileB.stat()).size !== size) return false;
  const chunkA = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
  const chunkB = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
  for (let position = 0; position < size;) {
    const [readA, readB] = await Promise.all([
      fileA.read(chunkA, 0, COMPARE_CHUNK_BYTES, position),
      fileB.read(chunkB, 0, COMPARE_CHUNK_BYTES, position),
    ]);
    const bytes = Math.min(readA.bytesRead, readB.bytesRead);
    if (bytes === 0 || !chunkA.subarray(0, bytes).equals(chunkB.subarray(0, bytes))) return false;
    position += bytes;
  }
  return true;
}

/** The staged copy with the same bytes as `sourcePath`. Its directory was named after their hash, so an unchanged binary needs no hashing. */
async function findStagedCopy(sourcePath: string, runtimeDir: string): Promise<StagedProxyBinary | null> {
  for (const name of await readdir(runtimeDir).catch(() => [])) {
    if (!SHA256_HEX_RE.test(name)) continue;
    const stagedPath = path.join(runtimeDir, name, path.basename(sourcePath));
    if (await sameContents(sourcePath, stagedPath).catch(() => false)) return { stagedPath, binaryHash: name };
  }
  return null;
}

async function ensureExecutable(sourcePath: string, targetPath: string): Promise<void> {
  if (process.platform === 'win32') return;
  const mode = ((await stat(sourcePath)).mode & 0o777) | EXECUTABLE_BITS;
  await chmod(targetPath, mode);
}

/**
 * Stages `sourcePath` under `<runtimeDir>/<sha256>/<basename>` so the running proxy
 * never executes from Spillway.app, Windows `$INSTDIR`, or a Linux AppImage FUSE mount.
 */
export async function stageProxyBinary(sourcePath: string, runtimeDir: string): Promise<StagedProxyBinary> {
  const staged = await findStagedCopy(sourcePath, runtimeDir);
  if (staged) {
    await ensureExecutable(sourcePath, staged.stagedPath);
    return staged;
  }

  const binaryHash = await hashFileSha256(sourcePath);
  const targetDir = path.join(runtimeDir, binaryHash);
  const stagedPath = path.join(targetDir, path.basename(sourcePath));
  await mkdir(targetDir, { recursive: true });
  const tmpPath = `${stagedPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await copyFile(sourcePath, tmpPath);
    await ensureExecutable(sourcePath, tmpPath);
    await rename(tmpPath, stagedPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    // Another process may have finished staging the identical content concurrently.
    if (existsSync(stagedPath) && (await hashFileSha256(stagedPath)) === binaryHash) {
      return { stagedPath, binaryHash };
    }
    throw err;
  }
  return { stagedPath, binaryHash };
}

/** Removes unused content-addressed proxy runtime directories; skips locked or non-hash entries. */
export function pruneProxyRuntime(activeHash: string, runtimeDir: string): void {
  let entries: string[];
  try {
    entries = readdirSync(runtimeDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === activeHash || !SHA256_HEX_RE.test(name)) continue;
    try {
      rmSync(path.join(runtimeDir, name), { recursive: true, force: true });
    } catch {
      // Locked on Windows or already removed; retry on next clean start.
    }
  }
}
