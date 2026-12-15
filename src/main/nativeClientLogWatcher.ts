import { fork, type ChildProcess } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { FseventsConstants, HostMessage, HostRequest } from './fseventsHost';
import { isClientLogFile } from './clientLogPaths';

export interface NativeClientLogEvents {
  constants: FseventsConstants;
  /** Resolves once the stream is registered, so later changes are reported. `failed`: the stream was lost after that. */
  watch(dir: string, callback: (file: string, flags: number) => void, failed: (e: Error) => void): Promise<() => Promise<void>>;
}

interface Watch {
  callback: (file: string, flags: number) => void;
  failed: (e: Error) => void;
  /** Set until the host confirms the stream. */
  starting?: { resolve: () => void; reject: (e: Error) => void };
}

/** Worker-side handle on the fsevents host process; stops return at once, without waiting on fseventsd. */
class FseventsHost implements NativeClientLogEvents {
  private nextId = 0;
  private watches = new Map<number, Watch>();
  private killed = false;
  constructor(private child: ChildProcess, readonly constants: FseventsConstants) {
    child.on('message', (message: HostMessage) => {
      if ('events' in message) for (const [id, file, flags] of message.events) this.watches.get(id)?.callback(file, flags);
      else if ('watching' in message) {
        const watch = this.watches.get(message.watching);
        watch?.starting?.resolve();
        if (watch) watch.starting = undefined;
      } else if ('failed' in message) this.lose(message.failed, new Error(message.error));
    });
    child.once('exit', (code, signal) => {
      if (current === this) { current = undefined; started = undefined; }
      const error = new Error(`fsevents host exited (${signal ?? code})`);
      for (const id of [...this.watches.keys()]) this.lose(id, error);
    });
  }
  async watch(dir: string, callback: Watch['callback'], failed: Watch['failed']): Promise<() => Promise<void>> {
    if (!this.child.connected) throw new Error('fsevents host is not running');
    const id = ++this.nextId;
    const registered = new Promise<void>((resolve, reject) => { this.watches.set(id, { callback, failed, starting: { resolve, reject } }); });
    // Referenced only while watching, so an idle host never keeps its parent alive.
    if (this.watches.size === 1) this.child.channel?.ref();
    this.request({ watch: id, path: dir });
    await registered;
    return () => {
      if (this.release(id)) this.request({ stop: id });
      return Promise.resolve();
    };
  }
  kill(): void { this.killed = true; this.child.kill('SIGKILL'); }
  private request(request: HostRequest): void { if (this.child.connected) this.child.send(request); }
  private release(id: number): boolean {
    if (!this.watches.delete(id)) return false;
    if (!this.watches.size) this.child.channel?.unref();
    return true;
  }
  /** A pending watch rejects; a running one reports `failed`, except after a deliberate kill. */
  private lose(id: number, error: Error): void {
    const watch = this.watches.get(id);
    if (!watch || !this.release(id)) return;
    if (watch.starting) watch.starting.reject(error);
    else if (!this.killed) watch.failed(error);
  }
}

let current: FseventsHost | undefined;
let started: Promise<FseventsHost | null> | undefined;
let hostPath: string | undefined;

/** The built host script. The main process resolves it: electron-vite can't nest a `?modulePath` entry in a worker. */
export function configureFseventsHost(path: string): void { hostPath = path; }

/** Starts a host; null when the optional fsevents module is missing. `execArgv` is for tests. */
export function startFseventsHost(execArgv: string[] = []): Promise<FseventsHost | null> {
  if (!hostPath) return Promise.reject(new Error('fsevents host path is not configured'));
  const child = fork(hostPath, [], {
    execArgv, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    // Electron runs the script as plain Node; under Vitest execPath is Node already.
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  child.unref();
  child.on('error', (e) => console.warn('[activity] fsevents host error:', e));
  return new Promise((resolve, reject) => {
    const exited = (code: number | null, signal: string | null) => reject(new Error(`fsevents host exited before it was ready (${signal ?? code})`));
    // A failed spawn may emit only `error`, never `exit`.
    child.once('exit', exited).once('error', reject);
    child.once('message', (message: HostMessage) => {
      child.off('exit', exited).off('error', reject);
      if ('ready' in message) { child.channel?.unref(); resolve(new FseventsHost(child, message.ready)); return; }
      child.kill('SIGKILL');
      if ('unavailable' in message) resolve(null);
      else reject(new Error(`fsevents host sent ${JSON.stringify(message)} before it was ready`));
    });
  });
}

/** One host per activity worker, started on first use; a host that exits is replaced on the next load. */
export function loadNativeClientLogEvents(): Promise<NativeClientLogEvents | null> {
  if (process.platform !== 'darwin') return Promise.resolve(null);
  if (started) return started;
  const pending: Promise<FseventsHost | null> = startFseventsHost().then((host) => {
    // Stopped while starting: the worker is closing.
    if (started !== pending) { host?.kill(); return null; }
    current = host ?? undefined;
    return host;
  }, (e: unknown) => { if (started === pending) started = undefined; throw e; });
  started = pending;
  return pending;
}

/** Ends the host without stopping its streams: SIGKILL skips the fseventsd calls and fsevents' exit deadlock. */
export function stopNativeClientLogHost(): void {
  const host = current;
  current = undefined;
  started = undefined;
  host?.kill();
}

/** Watch the nearest existing parent so missing/replaced roots remain discoverable. */
export async function watchNativeClientLogs(
  native: NativeClientLogEvents, parent: string, dir: string,
  dirty: (file: string) => void, reconcile: () => void, failed: (e: Error) => void,
  match: (file: string) => boolean = isClientLogFile, skip?: (file: string) => boolean,
): Promise<() => Promise<void>> {
  const canonical = await realpath(parent);
  const c = native.constants;
  const rescan = c.MustScanSubDirs | c.UserDropped | c.KernelDropped | c.EventIdsWrapped | c.RootChanged | c.Mount | c.Unmount;
  let closed = false;
  // FSEvents does not traverse a symlinked log root; keep its parent watch for replacement too.
  const roots = [{ physical: canonical, logical: parent }];
  try {
    const target = await realpath(dir);
    if (target !== path.resolve(canonical, path.relative(parent, dir))) roots.push({ physical: target, logical: dir });
  } catch (e) {
    if (!['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
  }
  const stops: (() => Promise<void>)[] = [];
  const receive = (physical: string, logicalRoot: string, file: string, flags: number) => {
    if (closed) return;
    // Loss may be reported for the stream/volume, outside the client subtree.
    if (!file || (flags & rescan)) { reconcile(); return; }
    const relative = path.relative(physical, file);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return;
    const logical = path.resolve(logicalRoot, relative);
    if (logical === dir || dir.startsWith(`${logical}${path.sep}`)) { reconcile(); return; }
    if (!logical.startsWith(`${dir}${path.sep}`) || skip?.(logical)) return;
    if (flags & c.ItemIsDir) {
      if (flags & (c.ItemCreated | c.ItemRemoved | c.ItemRenamed)) dirty(logical);
    } else if (match(logical)) dirty(logical);
  };
  try {
    for (const root of roots) {
      stops.push(await native.watch(root.physical, (file, flags) => receive(root.physical, root.logical, file, flags), (e) => { if (!closed) failed(e); }));
    }
  } catch (e) {
    closed = true;
    await Promise.allSettled(stops.map((stop) => stop()));
    throw e;
  }
  return async () => { closed = true; await Promise.all(stops.map((stop) => stop())); };
}
