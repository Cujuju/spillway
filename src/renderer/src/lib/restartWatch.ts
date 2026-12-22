/** How often a restarting instance is asked for its version. */
export const RESTART_POLL_MS = 2_000;
/** An unreachable host can hold a request for minutes; past this it counts as not answering. */
export const RESTART_PROBE_TIMEOUT_MS = 5_000;
/** systemd allows a stop 90 s by default; this doubles it to cover unpacking and startup. */
export const RESTART_OVERDUE_MS = 3 * 60_000;

/** An install this window asked for, kept until its outcome is known. */
export interface PendingRestart {
  from: string;
  to: string;
  startedAt: number;
}

export type RestartStep =
  | { kind: 'installing'; to: string }
  | { kind: 'restarting'; to: string }
  /** Still not answering after RESTART_OVERDUE_MS; polling goes on. */
  | { kind: 'overdue'; to: string }
  | { kind: 'done'; version: string }
  | { kind: 'failed'; message: string };

/** `signed-out`: the web server answers but forgot this browser's session, as it does when it restarts. */
export type RestartProbe = { version: string } | 'signed-out';

export interface RestartWatchOptions {
  install(): Promise<void>;
  probe(): Promise<RestartProbe>;
  load(): PendingRestart | null;
  save(pending: PendingRestart | null): void;
  /** Loads the page again, so its code, state and subscriptions match the restarted instance. */
  reload(): void;
  /** The restart closes this window too, so a page that resumes on the old version proves the install failed. */
  closesWindow: boolean;
  onStep(step: RestartStep | null): void;
}

/** Follows one instance from "Restart and install" until it answers again, across page reloads. */
export function createRestartWatch(options: RestartWatchOptions) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped when a watch starts or ends, so late answers from an earlier one are dropped. */
  let run = 0;
  /** This page was open before the instance came back, so what it shows is out of date. */
  let stale = false;
  let wentDown = false;

  const end = (step: RestartStep | null) => {
    run++;
    clearTimeout(timer);
    options.save(null);
    options.onStep(step);
  };
  const notInstalled = ({ from, to }: PendingRestart): RestartStep =>
    ({ kind: 'failed', message: `Version ${to} did not install. Still running ${from}.` });

  /** Null when the instance does not answer in time. */
  async function ask(): Promise<RestartProbe | null> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => { timeout = setTimeout(() => resolve(null), RESTART_PROBE_TIMEOUT_MS); });
    // A refused or dropped connection is the expected answer while the instance restarts.
    try { return await Promise.race([options.probe().catch(() => null), late]); }
    finally { clearTimeout(timeout); }
  }

  async function poll(pending: PendingRestart, current: number): Promise<void> {
    const answer = await ask();
    if (current !== run) return;
    const { from, to } = pending;
    const overdue = Date.now() - pending.startedAt > RESTART_OVERDUE_MS;
    if (answer === 'signed-out') return options.reload();
    if (answer && answer.version !== from) return stale ? options.reload() : end({ kind: 'done', version: answer.version });
    // It restarted without installing: everything this page read before that is out of date too.
    if (answer && overdue && wentDown) return options.reload();
    if (answer && (overdue || (options.closesWindow && !stale))) return end(notInstalled(pending));
    stale = true;
    wentDown ||= answer === null;
    options.onStep({ kind: !wentDown ? 'installing' : overdue ? 'overdue' : 'restarting', to });
    timer = setTimeout(() => void poll(pending, current), RESTART_POLL_MS);
  }

  return {
    /** Picks up an install that was still pending when the page last closed or reloaded. */
    resume(): void {
      const pending = options.load();
      if (pending) void poll(pending, ++run);
    },
    async install(from: string, to: string): Promise<void> {
      const pending: PendingRestart = { from, to, startedAt: Date.now() };
      const current = ++run;
      clearTimeout(timer);
      stale = true;
      wentDown = false;
      options.save(pending);
      options.onStep({ kind: 'installing', to });
      timer = setTimeout(() => void poll(pending, current), RESTART_POLL_MS);
      try {
        await options.install();
      } catch (err) {
        // The restart can also cut this call off. Only an instance still answering on the old version refused it.
        const answer = await ask();
        if (current === run && answer && answer !== 'signed-out' && answer.version === from) {
          end({ kind: 'failed', message: err instanceof Error ? err.message : String(err) });
        }
      }
    },
    dismiss: () => end(null),
  };
}
