import { EVENTS, INVOKE, SEND, type DesktopApi } from '@shared/ipc';
import type { HourCycle } from '@shared/timeFormat';

export type WebAuthStatus =
  | { authenticated: false }
  | { authenticated: true; platform: string; hourCycle: HourCycle; isWeb: true };

export async function fetchAuthStatus(): Promise<WebAuthStatus> {
  const res = await fetch('/api/auth/status', { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`Auth status failed (${res.status})`);
  return res.json() as Promise<WebAuthStatus>;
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

async function rpcCall(method: string, args: unknown[]): Promise<unknown> {
  while (args.length > 0 && args.at(-1) === undefined) args.pop();
  const res = await fetch(`/api/rpc/${encodeURIComponent(method)}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ args }),
  });
  const body = await res.json().catch(() => null) as { result?: unknown; error?: { message?: string } } | null;
  if (!res.ok) {
    throw new Error(body?.error?.message ?? `RPC ${method} failed (${res.status})`);
  }
  return body?.result;
}

/** Browser-side DesktopApi shim backed by HTTP RPC and Server-Sent Events. */
export function createWebApi(status: { platform: string; hourCycle: HourCycle }): DesktopApi {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const events = new EventSource('/api/events', { withCredentials: true });
  events.onmessage = (event) => {
    try {
      const parsed = JSON.parse(event.data as string) as { channel?: unknown; payload?: unknown };
      if (typeof parsed.channel !== 'string') return;
      const set = listeners.get(parsed.channel);
      if (!set) return;
      for (const cb of set) cb(parsed.payload);
    } catch (err) {
      console.error('[webApi] invalid SSE payload:', err);
    }
  };

  const api: Record<string, unknown> = {
    platform: status.platform,
    hourCycle: status.hourCycle,
    noticeOverlaySupported: false,
    isWeb: true,
  };

  for (const method of Object.keys(INVOKE)) {
    api[method] = (...args: unknown[]) => rpcCall(method, args);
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
        method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
      }).catch(() => undefined); }
      : () => undefined;
  }

  for (const [method, channel] of Object.entries(EVENTS)) {
    api[method] = (cb: (payload: unknown) => void) => {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(cb);
      return () => { set.delete(cb); };
    };
  }

  return api as unknown as DesktopApi;
}
