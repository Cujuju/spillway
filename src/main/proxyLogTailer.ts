import { closeSync, openSync, readSync, statSync, watch, type FSWatcher } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

/** Backfill window when adopting an already-running proxy's existing log file. */
const ADOPT_TAIL_BYTES = 128 * 1024;
/** Bounded read chunk so a bursty log never spikes main-process memory. */
const TAIL_READ_CHUNK_BYTES = 64 * 1024;
/** Fallback poll catches size updates that fs.watch coalesces on inherited child descriptors. */
const TAIL_POLL_MS = 500;

export interface ProxyLogTailerOptions {
  /** True for a fresh proxy spawn (read from byte 0); false when adopting an existing log. */
  fromStart: boolean;
  onChunk: (text: string) => void;
  pollMs?: number;
}

/** Tails `proxy.log` into `LogBuffer` without parent-owned stdout/stderr pipes. */
export class ProxyLogTailer {
  private file: string | null = null;
  private offset = 0;
  private watcher: FSWatcher | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private decoder = new StringDecoder('utf8');
  private onChunk: ((text: string) => void) | null = null;
  private readonly buffer = Buffer.allocUnsafe(TAIL_READ_CHUNK_BYTES);

  start(filePath: string, options: ProxyLogTailerOptions): void {
    this.stop();
    this.file = filePath;
    this.onChunk = options.onChunk;
    this.decoder = new StringDecoder('utf8');

    let initialSize = 0;
    try {
      initialSize = statSync(filePath).size;
    } catch {
      initialSize = 0;
    }

    if (options.fromStart || initialSize <= ADOPT_TAIL_BYTES) {
      this.offset = 0;
    } else {
      this.offset = initialSize - ADOPT_TAIL_BYTES;
      // Skip the partial line before the first newline when joining mid-file.
      this.skipPartialLine(filePath);
    }

    this.poll();
    try {
      this.watcher = watch(filePath, () => this.poll());
      this.watcher.on('error', () => undefined);
    } catch {
      // Poll timer still tails if the file cannot be watched directly.
    }
    this.pollTimer = setInterval(() => this.poll(), options.pollMs ?? TAIL_POLL_MS);
    this.pollTimer.unref?.();
  }

  poll(): void {
    const file = this.file;
    const onChunk = this.onChunk;
    if (!file || !onChunk) return;

    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return;
    }
    if (size < this.offset) {
      // File was truncated or rotated underneath us; resume from byte 0.
      this.offset = 0;
      this.decoder = new StringDecoder('utf8');
    }
    if (size === this.offset) return;

    let fd: number;
    try {
      fd = openSync(file, 'r');
    } catch {
      return;
    }
    try {
      while (this.offset < size) {
        const toRead = Math.min(this.buffer.length, size - this.offset);
        const bytesRead = readSync(fd, this.buffer, 0, toRead, this.offset);
        if (bytesRead <= 0) break;
        this.offset += bytesRead;
        const text = this.decoder.write(this.buffer.subarray(0, bytesRead));
        if (text) onChunk(text);
      }
    } finally {
      closeSync(fd);
    }
  }

  stop(): void {
    if (this.watcher) {
      try { this.watcher.close(); } catch { /* Already closed. */ }
      this.watcher = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    const tail = this.decoder.end();
    if (tail && this.onChunk) this.onChunk(tail);
    this.file = null;
    this.onChunk = null;
    this.offset = 0;
  }

  private skipPartialLine(filePath: string): void {
    let fd: number;
    try {
      fd = openSync(filePath, 'r');
    } catch {
      return;
    }
    try {
      const bytesRead = readSync(fd, this.buffer, 0, this.buffer.length, this.offset);
      if (bytesRead <= 0) return;
      const nl = this.buffer.subarray(0, bytesRead).indexOf(0x0a);
      if (nl >= 0) this.offset += nl + 1;
    } finally {
      closeSync(fd);
    }
  }
}
