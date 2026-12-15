// Owns the activity worker's FSEvents streams: stops block on fseventsd and exiting with one open deadlocks (#614, #187); SIGKILL skips both.
// Standalone: no runtime project imports.
import { createRequire } from 'node:module';

export type FseventsConstants = Record<'MustScanSubDirs' | 'UserDropped' | 'KernelDropped' | 'EventIdsWrapped' | 'RootChanged' | 'Mount' | 'Unmount' | 'ItemIsDir' | 'ItemCreated' | 'ItemRemoved' | 'ItemRenamed', number>;
export type HostRequest = { watch: number; path: string } | { stop: number };
/** `events`: [watch id, path, flags], batched per event-loop turn. */
export type HostMessage = { ready: FseventsConstants } | { unavailable: true } | { watching: number } | { events: [number, string, number][] } | { failed: number; error: string };
interface Fsevents { constants: FseventsConstants; watch(path: string, callback: (file: string, flags: number) => void): () => Promise<void> }

const send = (message: HostMessage) => process.send!(message);
// The parent closed the channel (quit, crash or worker teardown): leave without fsevents' teardown.
process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));

function load(): Fsevents | null {
  try { return createRequire(import.meta.url)('fsevents') as Fsevents; }
  catch (e) {
    const error = e as NodeJS.ErrnoException;
    if (error.code === 'MODULE_NOT_FOUND' && error.message.startsWith("Cannot find module 'fsevents'")) return null;
    throw e;
  }
}
const fsevents = load();
const stops = new Map<number, () => Promise<void>>();
let batch: [number, string, number][] = [];
const flush = () => { send({ events: batch }); batch = []; };
process.on('message', (request: HostRequest) => {
  if (!fsevents) return;
  if ('stop' in request) {
    const stop = stops.get(request.stop);
    stops.delete(request.stop);
    void stop?.();
    return;
  }
  const id = request.watch;
  try {
    stops.set(id, fsevents.watch(request.path, (file, flags) => {
      if (!stops.has(id)) return;
      if (!batch.length) setImmediate(flush);
      batch.push([id, file, flags]);
    }));
    // fsevents registered the stream before returning: later changes are reported.
    send({ watching: id });
  } catch (e) { send({ failed: id, error: String(e) }); }
});
// Without fsevents the parent kills this process and falls back to Node's watcher.
send(fsevents ? { ready: fsevents.constants } : { unavailable: true });
