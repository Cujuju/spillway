import { EVENTS, INVOKE, PAGE_HEADER, PAGE_PARAMETER, PAGE_RELOAD, SEND, type DesktopApi } from '@shared/ipc';
import type { HourCycle } from '@shared/timeFormat';

export type WebAuthStatus =
  | { authenticated: false }
  | { authenticated: true; platform: string; hourCycle: HourCycle; isWeb: true; view?: WebPageView };

/** Which Spillway this page is bound to, when the one serving it can show others. */
interface WebPageView { page: string; shown: string | null }

const HTTP_UNAUTHORIZED = 401;
const HTTP_CONFLICT = 409;
/** How often a server that isn't answering is asked whether it still knows this browser. */
const SESSION_CHECK_MS = 5_000;

export async function fetchAuthStatus(): Promise<WebAuthStatus> {
  const res = await fetch('/api/auth/status', { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`Auth status failed (${res.status})`);
  return res.json() as Promise<WebAuthStatus>;
}

let checkingSession: Promise<void> | undefined;
/** Resolves once the server confirms it knows this browser. It forgets its sessions when it restarts; loading the page again then asks to sign in. */
function checkSession(): Promise<void> {
  return checkingSession ??= (async () => {
    for (;;) {
      const status = await fetchAuthStatus().catch(() => null);
      if (status && !status.authenticated) {
        location.reload();
        // The page is going away.
        return new Promise<void>(() => {});
      }
      if (status) return;
      await new Promise((resolve) => { setTimeout(resolve, SESSION_CHECK_MS); });
    }
  })().finally(() => { checkingSession = undefined; });
}

/** A one-time code comes from a `--login-url` link. */
export async function signIn(credential: { token: string } | { code: string }): Promise<void> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(credential),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
    throw new Error(body?.error?.message ?? `Sign-in failed (${res.status})`);
  }
}

async function copyText(text: string): Promise<void> {
  if (window.isSecureContext) return navigator.clipboard.writeText(text);
  // Browsers withhold the Clipboard API over plain HTTP, which a LAN address uses.
  const focused = document.activeElement;
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.append(field);
  field.select();
  const copied = document.execCommand('copy');
  field.remove();
  if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  if (!copied) throw new Error('This browser blocked copying');
}

/** Names the page a call comes from, so a stale one is refused. */
const pageHeaders = (page: string | undefined): Record<string, string> =>
  ({ 'content-type': 'application/json', ...(page === undefined ? {} : { [PAGE_HEADER]: page }) });

async function rpcCall(method: string, args: unknown[], page: string | undefined): Promise<unknown> {
  while (args.length > 0 && args.at(-1) === undefined) args.pop();
  const res = await fetch(`/api/rpc/${encodeURIComponent(method)}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: pageHeaders(page),
    body: JSON.stringify({ args }),
  });
  const body = await res.json().catch(() => null) as { result?: unknown; error?: { message?: string } } | null;
  if (!res.ok) {
    // Another tab of this browser switched instances, and this one missed the event.
    if (res.status === HTTP_CONFLICT) location.reload();
    if (res.status === HTTP_UNAUTHORIZED) void checkSession();
    throw new Error(body?.error?.message ?? `RPC ${method} failed (${res.status})`);
  }
  return body?.result;
}

/** Browser-side DesktopApi shim backed by HTTP RPC and Server-Sent Events. */
export function createWebApi(status: { platform: string; hourCycle: HourCycle; view?: WebPageView }): DesktopApi {
  const { view } = status;
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const dispatch = (channel: string, payload: unknown) => { for (const cb of listeners.get(channel) ?? []) cb(payload); };
  const eventsUrl = view ? `/api/events?${PAGE_PARAMETER}=${encodeURIComponent(view.page)}` : '/api/events';
  let dropped = false;
  function connect(): void {
    const events = new EventSource(eventsUrl, { withCredentials: true });
    // It retries a dropped connection itself, but closes for good on an error reply, such as a proxy's while the server restarts.
    events.onerror = () => {
      dropped = true;
      if (events.readyState === EventSource.CLOSED) void checkSession().then(() => { setTimeout(connect, SESSION_CHECK_MS); });
    };
    events.onopen = () => {
      // Open Activity reports follow resets, not the store's catching up.
      if (dropped) for (const channel of [EVENTS.onResync, EVENTS.onActivityReset]) dispatch(channel, undefined);
      dropped = false;
    };
    events.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data as string) as { channel?: unknown; payload?: unknown };
        if (typeof parsed.channel !== 'string') return;
        if (parsed.channel === PAGE_RELOAD) return location.reload();
        dispatch(parsed.channel, parsed.payload);
      } catch (err) {
        console.error('[webApi] invalid SSE payload:', err);
      }
    };
  }
  connect();

  const api: Record<string, unknown> = {
    platform: status.platform,
    hourCycle: status.hourCycle,
    noticeOverlaySupported: false,
    isWeb: true,
    webView: view && { shown: view.shown },
  };

  for (const method of Object.keys(INVOKE)) {
    api[method] = (...args: unknown[]) => rpcCall(method, args, view?.page);
  }

  api.copyText = copyText;
  api.openExternal = async (url: string) => {
    if (/^https?:\/\//.test(url)) window.open(url, '_blank', 'noopener,noreferrer');
  };
  api.setLimitTrays = async () => undefined;
  api.setAppTooltip = async () => undefined;
  api.taskbarDark = async () => true;

  for (const method of Object.keys(SEND)) {
    api[method] = method === 'quit'
      ? () => { void fetch('/api/send/quit', {
        method: 'POST', credentials: 'same-origin', headers: pageHeaders(view?.page),
      }).catch(() => undefined); }
      : () => undefined;
  }

  for (const [method, channel] of Object.entries(EVENTS)) {
    api[method] = (cb: (payload?: unknown) => void, delivery?: 'notify') => {
      const listener = delivery === 'notify' ? () => cb() : cb;
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(listener);
      return () => { set.delete(listener); };
    };
  }

  return api as unknown as DesktopApi;
}
