import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configureFseventsHost, loadNativeClientLogEvents, startFseventsHost, stopNativeClientLogHost, type NativeClientLogEvents } from './nativeClientLogWatcher';

// Needs the optional fsevents module, installed on macOS only.
const darwin = it.skipIf(process.platform !== 'darwin');
type Host = NonNullable<Awaited<ReturnType<typeof startFseventsHost>>>;
const childOf = (host: NativeClientLogEvents) => (host as Host)['child'];
// The source runs directly under Node's type stripping.
configureFseventsHost(path.join(import.meta.dirname, 'fseventsHost.ts'));
let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'spillway-fsevents-host-')); });
afterEach(async () => { stopNativeClientLogHost(); await rm(dir, { recursive: true, force: true }); });

darwin('kills the host with SIGKILL at close, without reporting its streams lost, and starts a new one on next use', async () => {
  const host = (await loadNativeClientLogEvents())!;
  const failed = vi.fn();
  await host.watch(dir, vi.fn(), failed);
  const exit = once(childOf(host), 'exit');
  stopNativeClientLogHost();
  expect((await exit)[1]).toBe('SIGKILL');
  expect(failed).not.toHaveBeenCalled();
  expect(await loadNativeClientLogEvents()).not.toBe(host);
});

darwin('reports every stream lost when the host dies, and replaces it on next use', async () => {
  const host = (await loadNativeClientLogEvents())!;
  const failed = vi.fn();
  const stop = await host.watch(dir, vi.fn(), failed);
  const child = childOf(host);
  const exit = once(child, 'exit');
  process.kill(child.pid!, 'SIGKILL');
  await exit;
  expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining('exited') }));
  await expect(stop()).resolves.toBeUndefined();
  await expect(host.watch(dir, vi.fn(), vi.fn())).rejects.toThrow('not running');
  expect(await loadNativeClientLogEvents()).not.toBe(host);
});

darwin('kills itself when its channel closes, as when the worker is torn down', async () => {
  const host = (await startFseventsHost())!;
  await host.watch(dir, vi.fn(), vi.fn());
  const child = childOf(host);
  const exit = once(child, 'exit');
  child.disconnect();
  expect((await exit)[1]).toBe('SIGKILL');
});

darwin('does not hand out a host that finishes starting after close', async () => {
  const starting = loadNativeClientLogEvents();
  stopNativeClientLogHost();
  await expect(starting).resolves.toBeNull();
});

darwin('rejects a watch the host had not confirmed when it is killed, so close never waits on it', async () => {
  const host = (await startFseventsHost())!;
  const pending = host.watch(dir, vi.fn(), vi.fn());
  host.kill();
  await expect(pending).rejects.toThrow('exited');
});

it('rejects when the host exits before it is ready', async () => {
  const exits = path.join(dir, 'exits.mjs');
  await writeFile(exits, 'process.exit(3);');
  configureFseventsHost(exits);
  try { await expect(startFseventsHost()).rejects.toThrow(); }
  finally { configureFseventsHost(path.join(import.meta.dirname, 'fseventsHost.ts')); }
});
