import type { OAuthStart, OAuthStatus, OAuthTarget } from '@shared/types';

/** Matches the dashboard's own "is it done yet" cadence without hammering the proxy. */
export const POLL_MS = 1_500;
/** Polling outlasts the proxy's own deadline by this much, so its timeout error arrives first. */
const STATUS_GRACE_MS = 10_000;
/** The proxy expires OAuth callback sessions after 5 minutes. */
const SESSION_TIMEOUT_MS = 5 * 60_000;
/** OpenAI device codes last 15 minutes; used when the proxy omits `expires_in`. */
const DEVICE_CODE_TIMEOUT_MS = 15 * 60_000;
/** Slowest proxy exchange after a device code is approved: Copilot's two sequential requests, 30 s each. */
const DEVICE_EXCHANGE_BUDGET_MS = 2 * 30_000;

/** How long the proxy may keep this sign-in pending, plus grace. */
export function pollWindowMs(session: OAuthStart): number {
  if (session.flow !== 'device') return SESSION_TIMEOUT_MS + STATUS_GRACE_MS;
  const codeLifetimeMs = session.expiresInSec !== null ? session.expiresInSec * 1000 : DEVICE_CODE_TIMEOUT_MS;
  return codeLifetimeMs + DEVICE_EXCHANGE_BUDGET_MS + STATUS_GRACE_MS;
}

export interface OAuthSessionApi {
  start(target: OAuthTarget): Promise<OAuthStart>;
  status(state: string): Promise<OAuthStatus>;
  cancel(state: string): Promise<void>;
  submit(state: string, input: string): Promise<void>;
}

export type OAuthSessionStep =
  | { kind: 'starting'; provider: string }
  | { kind: 'waiting'; provider: string; session: OAuthStart }
  | { kind: 'done'; provider: string }
  | { kind: 'error'; provider: string; message: string };

export const OAUTH_TIMEOUT_MESSAGE = 'Sign-in timed out. Start again when ready.';

/**
 * One sign-in at a time: start, poll until saved, cancel. Starting again, abandoning or disposing
 * releases the proxy session and drops every late result from the one before.
 */
export function createOAuthSession(api: OAuthSessionApi, onStep: (step: OAuthSessionStep) => void) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let deadline = 0;
  /** Bumped whenever the current sign-in starts, ends or is abandoned. */
  let attempt = 0;
  let active: { provider: string; session: OAuthStart } | null = null;
  /** One status read at a time; a stalled one must not stack more or outlive the deadline. */
  let reading = false;
  let disposed = false;
  const isCurrent = (run: number) => run === attempt && !disposed;

  const stopPolling = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
  /** Ends the current sign-in without a result and releases its proxy session. */
  const abandon = () => {
    attempt++;
    reading = false;
    stopPolling();
    if (active) void api.cancel(active.session.state).catch(() => undefined);
    active = null;
  };
  /** The proxy ended the sign-in itself, so there is nothing to cancel. */
  const finish = (step: OAuthSessionStep) => {
    attempt++;
    reading = false;
    stopPolling();
    active = null;
    onStep(step);
  };
  /** The sign-in may still be live on the proxy: release it before reporting. */
  const fail = (provider: string, message: string) => {
    abandon();
    onStep({ kind: 'error', provider, message });
  };

  const poll = async (provider: string, session: OAuthStart, run: number) => {
    if (reading) return;
    reading = true;
    try {
      const r = await api.status(session.state);
      if (!isCurrent(run)) return;
      reading = false;
      if (r.status === 'ok') return finish({ kind: 'done', provider });
      if (r.status === 'error') return finish({ kind: 'error', provider, message: r.error });
    } catch (e) {
      if (isCurrent(run)) fail(provider, (e as Error).message);
      return;
    }
    // Checked after reading status, so a login saved right at the deadline still counts.
    if (Date.now() > deadline) fail(provider, OAUTH_TIMEOUT_MESSAGE);
  };
  /** A read still pending past the deadline gets no more time: give up rather than wait on it. */
  const tick = (provider: string, session: OAuthStart, run: number) => {
    if (reading && Date.now() > deadline) fail(provider, OAUTH_TIMEOUT_MESSAGE);
    else void poll(provider, session, run);
  };

  const start = async (target: OAuthTarget) => {
    abandon();
    const run = attempt;
    const { provider } = target;
    onStep({ kind: 'starting', provider });
    try {
      const session = await api.start(target);
      // Replaced or disposed while starting: nothing will poll this session, so release it.
      if (!isCurrent(run)) {
        if (session.flow !== 'complete') void api.cancel(session.state).catch(() => undefined);
        return;
      }
      if (session.flow === 'complete') {
        finish({ kind: 'done', provider });
        return;
      }
      active = { provider, session };
      deadline = Date.now() + pollWindowMs(session);
      timer = setInterval(() => tick(provider, session, run), POLL_MS);
      onStep({ kind: 'waiting', provider, session });
    } catch (e) {
      if (isCurrent(run)) onStep({ kind: 'error', provider, message: (e as Error).message });
    }
  };

  /**
   * Posts a pasted redirect or code, then checks status at once. Resolves true when it applied to the
   * still-current sign-in; throws only for that sign-in.
   */
  const submit = async (input: string): Promise<boolean> => {
    const run = attempt, current = active;
    if (!current) return false;
    try {
      await api.submit(current.session.state, input);
    } catch (e) {
      if (isCurrent(run)) throw e;
      return false;
    }
    if (!isCurrent(run)) return false;
    void poll(current.provider, current.session, run);
    return true;
  };

  const dispose = () => {
    abandon();
    disposed = true;
  };

  return { start, submit, abandon, dispose };
}
