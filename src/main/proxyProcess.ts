import type { ChildProcess } from 'node:child_process';

/** How often an adopted detached proxy's PID is checked for unexpected exit. */
const ADOPTED_POLL_MS = 2_000;
/** Tight poll while waiting for a stopping adopted proxy to exit. */
const EXIT_WAIT_POLL_MS = 50;

export interface LiveProxy {
  readonly pid: number;
  readonly binaryHash: string;
  readonly envHash: string;
  readonly child: ChildProcess | null;
  readonly exited: Promise<void>;
  kill(signal: NodeJS.Signals): boolean;
  stopMonitor(): void;
}

/** True when `pid` still exists according to the OS (EPERM means alive under another user). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
  }
}

/** Polls until `pid` exits or `timeoutMs` elapses. */
export async function waitForPidExit(pid: number, timeoutMs: number, checkAlive = isPidAlive): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!checkAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, EXIT_WAIT_POLL_MS));
  }
  return !checkAlive(pid);
}

/** Kills a detached proxy PID directly; returns false if the process no longer exists. */
export function killPid(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

export function createSpawnedProxy(
  child: ChildProcess,
  pid: number,
  binaryHash: string,
  envHash: string,
): LiveProxy {
  let resolveExited!: () => void;
  const exited = new Promise<void>((resolve) => { resolveExited = resolve; });
  const onExit = () => resolveExited();
  child.once('exit', onExit);
  return {
    pid,
    binaryHash,
    envHash,
    child,
    exited,
    kill: (signal) => child.kill(signal),
    stopMonitor: () => { child.off('exit', onExit); },
  };
}

/**
 * Monitors an adopted detached proxy by PID. Residual risk: OS PID reuse after an
 * ungraceful proxy crash between polls is bounded by ADOPTED_POLL_MS.
 */
export function createAdoptedProxy(
  pid: number,
  binaryHash: string,
  envHash: string,
  onExit: () => void,
  checkAlive = isPidAlive,
  pollMs = ADOPTED_POLL_MS,
): LiveProxy {
  let resolveExited!: () => void;
  const exited = new Promise<void>((resolve) => { resolveExited = resolve; });
  let stopped = false;
  const finish = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    resolveExited();
    onExit();
  };
  const timer = setInterval(() => {
    if (!checkAlive(pid)) finish();
  }, pollMs);
  timer.unref?.();

  return {
    pid,
    binaryHash,
    envHash,
    child: null,
    exited,
    kill: (signal) => {
      const ok = killPid(pid, signal);
      if (!ok && !checkAlive(pid)) finish();
      return ok;
    },
    stopMonitor: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
