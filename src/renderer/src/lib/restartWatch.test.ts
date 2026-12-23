import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createRestartWatch, RESTART_OVERDUE_MS, RESTART_POLL_MS, RESTART_PROBE_TIMEOUT_MS,
  type PendingRestart, type RestartProbe, type RestartStep, type RestartWatchOptions,
} from './restartWatch';

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

const OLD = '1.0.0', NEW = '1.1.0';

/** One machine and the browser storage that outlives each page watching it. */
function machine(initial: PendingRestart | null = null) {
  const host = { answer: (async () => ({ version: OLD })) as () => Promise<RestartProbe>, stored: initial };
  const page = (overrides: Partial<RestartWatchOptions> = {}) => {
    const steps: (RestartStep | null)[] = [];
    const reload = vi.fn();
    const watch = createRestartWatch({
      install: async () => undefined, probe: () => host.answer(), load: () => host.stored, save: (p) => { host.stored = p; },
      reload, closesWindow: false, onStep: (s) => steps.push(s), ...overrides,
    });
    return { watch, steps, reload, last: () => steps.at(-1) };
  };
  return { host, page };
}
const down = () => Promise.reject(new Error('refused'));
const up = (version: string) => async () => ({ version });

it('shows the install at once, then the restart, then reloads into a confirmation', async () => {
  const { host, page } = machine();
  const before = page();
  const installing = before.watch.install(OLD, NEW);
  expect(before.last()).toEqual({ kind: 'installing', to: NEW });
  await installing;
  host.answer = down;
  await vi.advanceTimersByTimeAsync(RESTART_POLL_MS);
  expect(before.last()).toEqual({ kind: 'restarting', to: NEW });
  host.answer = up(NEW);
  await vi.advanceTimersByTimeAsync(RESTART_POLL_MS);
  expect(before.reload).toHaveBeenCalledOnce();

  const after = page();
  after.watch.resume();
  await vi.advanceTimersByTimeAsync(0);
  expect(after.last()).toEqual({ kind: 'done', version: NEW });
  expect(after.reload).not.toHaveBeenCalled();
  expect(host.stored).toBeNull();
});

it('reloads to the sign-in page when the restarted web server forgot the session, and stays pending', async () => {
  const { host, page } = machine();
  const web = page();
  await web.watch.install(OLD, NEW);
  host.answer = async () => 'signed-out';
  await vi.advanceTimersByTimeAsync(RESTART_POLL_MS);
  expect(web.reload).toHaveBeenCalledOnce();
  expect(host.stored).toMatchObject({ from: OLD, to: NEW });
});

it('reports the reason when the instance refuses the install', async () => {
  const { host, page } = machine();
  const { watch, last } = page({ install: () => Promise.reject(new Error('Staged update checksum mismatch')) });
  await watch.install(OLD, NEW);
  expect(last()).toEqual({ kind: 'failed', message: 'Staged update checksum mismatch' });
  expect(host.stored).toBeNull();
});

it('keeps waiting when the restart itself cuts the install call off', async () => {
  const { host, page } = machine();
  host.answer = down;
  const { watch, last } = page({ install: () => Promise.reject(new Error('socket hang up')) });
  await watch.install(OLD, NEW);
  await vi.advanceTimersByTimeAsync(RESTART_POLL_MS);
  expect(last()).toEqual({ kind: 'restarting', to: NEW });
});

it('says when the machine is overdue, and still notices it coming back', async () => {
  const { host, page } = machine();
  const { watch, last, reload } = page();
  await watch.install(OLD, NEW);
  // A request that never settles, as on a host that dropped off the network.
  host.answer = () => new Promise(() => undefined);
  await vi.advanceTimersByTimeAsync(RESTART_OVERDUE_MS + RESTART_POLL_MS + RESTART_PROBE_TIMEOUT_MS);
  expect(last()).toEqual({ kind: 'overdue', to: NEW });
  host.answer = up(NEW);
  await vi.advanceTimersByTimeAsync(RESTART_POLL_MS + RESTART_PROBE_TIMEOUT_MS);
  expect(reload).toHaveBeenCalledOnce();
});

it('fails when the machine keeps answering on the old version', async () => {
  const { host, page } = machine();
  const { watch, last } = page();
  await watch.install(OLD, NEW);
  await vi.advanceTimersByTimeAsync(RESTART_OVERDUE_MS + RESTART_POLL_MS);
  expect(last()).toMatchObject({ kind: 'failed' });
  expect(host.stored).toBeNull();
});

it('reloads before reporting a restart that came back on the old version', async () => {
  const { host, page } = machine();
  const before = page();
  await before.watch.install(OLD, NEW);
  host.answer = down;
  await vi.advanceTimersByTimeAsync(RESTART_POLL_MS);
  host.answer = up(OLD);
  await vi.advanceTimersByTimeAsync(RESTART_OVERDUE_MS);
  expect(before.reload).toHaveBeenCalledOnce();
  expect(before.last()).toEqual({ kind: 'restarting', to: NEW });

  const after = page();
  after.watch.resume();
  await vi.advanceTimersByTimeAsync(0);
  expect(after.last()).toMatchObject({ kind: 'failed' });
  expect(after.reload).not.toHaveBeenCalled();
});

it('fails at once when this app itself reopens on the old version', async () => {
  const { page } = machine({ from: OLD, to: NEW, startedAt: Date.now() });
  const { watch, last } = page({ closesWindow: true });
  watch.resume();
  await vi.advanceTimersByTimeAsync(0);
  expect(last()).toMatchObject({ kind: 'failed' });
});

const INSTALLING = { state: 'installing', from: OLD, version: NEW, nightly: false } as const;

it('follows an install the instance started itself, without asking for one', async () => {
  const { host, page } = machine();
  const install = vi.fn(async () => undefined);
  const { watch, last, reload } = page({ install });
  watch.follow(INSTALLING);
  expect(last()).toEqual({ kind: 'installing', to: NEW });
  expect(host.stored).toMatchObject({ from: OLD, to: NEW });
  host.answer = down;
  await vi.advanceTimersByTimeAsync(RESTART_POLL_MS);
  expect(last()).toEqual({ kind: 'restarting', to: NEW });
  host.answer = up(NEW);
  await vi.advanceTimersByTimeAsync(RESTART_POLL_MS);
  expect(reload).toHaveBeenCalledOnce();
  expect(install).not.toHaveBeenCalled();
});

it('reports why an install the instance started itself failed, and follows the next one', () => {
  const { host, page } = machine();
  const { watch, last } = page();
  watch.follow(INSTALLING);
  watch.follow({ state: 'error', message: 'disk full' });
  expect(last()).toEqual({ kind: 'failed', message: 'disk full' });
  expect(host.stored).toBeNull();
  watch.follow(INSTALLING);
  expect(last()).toEqual({ kind: 'installing', to: NEW });
});

it('ignores an update error that no reported install led to', async () => {
  const { page } = machine();
  const { watch, last } = page();
  watch.follow({ state: 'error', message: 'offline' });
  expect(last()).toBeUndefined();
  await watch.install(OLD, NEW);
  watch.follow({ state: 'error', message: 'offline' });
  expect(last()).toEqual({ kind: 'installing', to: NEW });
});
