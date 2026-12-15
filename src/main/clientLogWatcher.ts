import { constants, watch, type FSWatcher } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import { isClientLogFile } from './clientLogPaths';
import { loadNativeClientLogEvents, watchNativeClientLogs } from './nativeClientLogWatcher';

/** Retry once per reconciliation window; persistent OS failures must not turn polling into a scan loop. */
export const CLIENT_LOG_WATCH_RETRY_MS = 5 * 60_000;

function permissionDenied(e: unknown): boolean {
  const { code } = e as NodeJS.ErrnoException;
  return code === 'EACCES' || code === 'EPERM';
}

/** Parent watches detect root replacement; missing ancestors are advanced on each reconciliation. */
export class ClientLogWatcher {
  private handles: FSWatcher[] = [];
  private unreadable = new Set<string>();
  private closed = false;
  private logged = false;
  fallback = false;
  private retryAt = 0;
  private reconciledFailure = false;
  private nativeStop: (() => Promise<void>) | undefined;
  private closing: Promise<void> = Promise.resolve();
  private generation = 0;

  /** Windows' Node watcher reports overflow as a null filename; elsewhere Node hides drops, so only native streams skip timed scans. */
  get needsPeriodicReconcile(): boolean { return !this.nativeStop && process.platform !== 'win32'; }

  constructor(
    readonly dir: string, private dirty: (file: string) => void, private reconcile: () => void,
    private match: (file: string) => boolean = isClientLogFile, private skip?: (file: string) => boolean,
  ) {}

  async refresh(): Promise<void> {
    if (this.closed || (this.fallback && Date.now() < this.retryAt)) return;
    await this.closeHandles();
    if (this.closed) return;
    const generation = this.generation;
    let parent = path.dirname(this.dir);
    let target = this.dir;
    try {
      while (true) {
        try { await stat(parent); break; }
        catch (e) {
          if (!['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '') || parent === path.dirname(parent)) throw e;
          target = parent; parent = path.dirname(parent);
        }
      }
      for (const folder of this.unreadable) {
        try { await access(path.join(this.dir, folder), constants.R_OK | constants.X_OK); }
        catch (e) { if (permissionDenied(e)) continue; }
        this.unreadable.delete(folder);
      }
      if (this.closed) return;
      const native = await loadNativeClientLogEvents();
      if (native) {
        const current = () => !this.closed && generation === this.generation;
        const stop = await watchNativeClientLogs(native, parent, this.dir,
          (file) => { if (current()) this.dirty(file); },
          () => { if (current()) this.reconcile(); },
          (e) => { if (current()) this.lost(e); },
          this.match, this.skip);
        if (this.closed || generation !== this.generation) { await stop(); return; }
        this.nativeStop = stop;
        this.fallback = false;
        return;
      }
      this.add(watch(parent, (event, filename) => {
        if (filename === null || (event === 'rename' && filename.toString() === path.basename(target))) this.reconcile();
      }));
      this.watchRoot();
      this.fallback = false;
    } catch (e) { this.fail(e); }
  }

  private watchRoot(): void {
    const ignore = (relative: string) => {
      for (const folder of this.unreadable) {
        if (relative === folder || relative.startsWith(`${folder}${path.sep}`)) return true;
      }
      return false;
    };
    while (true) {
      try {
        this.add(watch(this.dir, { recursive: true, ignore: this.unreadable.size ? ignore : undefined }, (event, filename) => {
          if (filename === null || filename.toString() === path.basename(this.dir)) { this.reconcile(); return; }
          const file = path.resolve(this.dir, filename.toString());
          // A rename may be a new file or a populated directory; the poll stats it to tell.
          if ((event === 'rename' || this.match(file)) && !this.skip?.(file)) this.dirty(file);
        }), true);
        return;
      } catch (e) {
        if (this.excludeDenied(e)) continue;
        if (!['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
        return;
      }
    }
  }

  private excludeDenied(e: unknown): boolean {
    const folder = (e as NodeJS.ErrnoException).path;
    if (!folder || !permissionDenied(e)) return false;
    const relative = path.relative(this.dir, folder);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || this.unreadable.has(relative)) return false;
    this.unreadable.add(relative);
    this.dirty(folder);
    return true;
  }

  private add(handle: FSWatcher, recursive = false): void {
    this.handles.push(handle);
    handle.on('error', (e) => {
      if (this.closed || !this.handles.includes(handle)) return;
      if (recursive && this.excludeDenied(e)) {
        this.handles.splice(this.handles.indexOf(handle), 1);
        handle.close();
        try { this.watchRoot(); }
        catch (failure) { this.lost(failure); }
        return;
      }
      this.lost(e);
    });
  }

  /** A live watch failed: poll until the retry window, reconciling once for changes it may have missed. */
  private lost(e: unknown): void {
    this.fail(e);
    if (!this.reconciledFailure) { this.reconciledFailure = true; this.reconcile(); }
  }

  private fail(e: unknown): void {
    void this.closeHandles(); this.fallback = true;
    this.retryAt = Date.now() + CLIENT_LOG_WATCH_RETRY_MS;
    if (!this.logged) {
      console.warn('[activity] Client log watcher unavailable; polling every 30 seconds:', this.dir, e);
      this.logged = true;
    }
  }

  private closeHandles(): Promise<void> {
    this.generation++;
    for (const handle of this.handles) handle.close();
    this.handles = [];
    const stop = this.nativeStop;
    this.nativeStop = undefined;
    if (stop) this.closing = this.closing.then(stop).catch((e: unknown) => console.warn('[activity] Client log watcher close failed:', e));
    return this.closing;
  }
  close(): Promise<void> { this.closed = true; return this.closeHandles(); }
}
