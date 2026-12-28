import {
  EMPTY_DISPLAY_ORDER,
  normalizeActivityStyle,
  normalizeDisplayOrder,
  type MobileDisplayOrder,
  type QuotaActivityContent,
  type QuotaActivityStyle,
} from '@shared/mobileQuotaActivity';
import type { EarlyResetDismissal, EarlyResetDismissalInput } from '@shared/earlyResets';
import type { MobileDesktopInfo, MobileDismissEarlyResetsReply, MobileDismissEarlyResetsRequest, MobileLinkReply, MobileLinkResult, MobileRange, MobileResetCreditReply, MobileResetCreditRequest, MobileSnapshot, MobileTransport } from '@shared/mobileCompanion';
import type { ResetCreditOutcome } from '@shared/types';

export type MobileTab = 'dashboard' | 'graphs' | 'activity' | 'connection';
export interface MobileResume { tab: MobileTab; range: MobileRange; loadedRange: MobileRange; snapshot: MobileSnapshot }
type Chrome = {
  scheme: 'dark' | 'light' | 'system';
  tab: MobileTab;
  graphs?: 'true' | 'false';
  subpage?: 'true' | 'false';
  accent: string;
  background: string;
  editing: 'true' | 'false';
  /** A link form is open: the iPhone app keeps this page until Settings closes. Older apps ignore it. */
  form: 'true' | 'false';
  refresh: 'hidden' | 'ready' | 'busy';
};

export type MobileDesktopState = 'connected' | 'standby' | 'unreachable' | 'revoked';
/** Why the last request failed; recorded by DesktopStatusStore (mobile/ios/Spillway/DesktopStatus.swift). `status` is an HTTP error. */
export type MobileFailureKind = 'timeout' | 'offline' | 'unreachable' | 'invalid' | 'status' | 'revoked';
export interface MobileDesktopFailure { kind: MobileFailureKind; status?: number; at: number }
/** What the iPhone last learned about a desktop, kept while it is unreachable. `address` is display-safe; Tailcat has none. */
export interface MobileDesktopDetails { address?: string; reachedAt?: number; failure?: MobileDesktopFailure; about?: MobileDesktopInfo }
/** `local`: the last answer came over the local network. Older iPhone apps omit `local` and `details`. */
export interface MobileDesktop { id: string; name: string; transport: MobileTransport; state: MobileDesktopState; local?: boolean; details?: MobileDesktopDetails }
/** Paired desktops in priority order. `legacy`: an iPhone app that keeps one pairing and can't add or reorder. */
export interface MobileDesktops { desktops: MobileDesktop[]; canPair: boolean; startPairing: boolean; legacy: boolean }
export interface MobilePendingPairing { id: string; name: string; transport: MobileTransport; destination: string | null }

type Command =
  | { action: 'status' | 'desktops' | 'addDesktop' | 'scanSupported' | 'scan' | 'pendingPairingLink' | 'activityStatus' | 'endActivity' | 'displayOrder' }
  | { action: 'confirmPairingLink' | 'dismissPairingLink'; id: string }
  | { action: 'setActivity'; hidden: string; content: string; style: QuotaActivityStyle }
  | { action: 'setActivityPreferences'; hidden: string; style: QuotaActivityStyle; content?: string }
  | { action: 'setDisplayOrder'; order: string; content?: string }
  | { action: 'scrollLock'; locked: 'true' | 'false' }
  | { action: 'forget'; id?: string }
  | { action: 'reorder'; ids: string }
  | { action: 'pair'; code: string }
  | { action: 'snapshot'; range: MobileRange }
  | { action: 'useResetCredit'; payload: string }
  | { action: 'dismissEarlyResets'; payload: string }
  | { action: 'linkSpillway'; id: string; link?: string }
  | { action: 'resume' }
  | ({ action: 'chrome' } & Chrome);

/** What an iPhone app older than an action answers. */
const UNKNOWN_ACTION = 'Unknown app request.';
const LEGACY_NAME = 'Spillway desktop';
const ORDER_STORAGE_KEY = 'spillway.mobile.displayOrder';

async function invoke<T>(command: Command): Promise<T> {
  const native = (window as Window & {
    webkit?: { messageHandlers: { spillway: { postMessage(command: Command): Promise<string> } } };
  }).webkit?.messageHandlers.spillway;
  if (!native) throw new Error('Open Spillway on iPhone to connect.');
  return JSON.parse(await native.postMessage(command)) as T;
}

/** Desktop releases serve this UI to older iPhone apps, which only answer `status`. */
async function desktops(): Promise<MobileDesktops> {
  try {
    return { ...await invoke<Omit<MobileDesktops, 'legacy'>>({ action: 'desktops' }), legacy: false };
  } catch {
    const transport = await invoke<MobileTransport | null>({ action: 'status' });
    const only: MobileDesktop[] = transport ? [{ id: '', name: LEGACY_NAME, transport, state: 'connected' }] : [];
    return { desktops: only, canPair: false, startPairing: false, legacy: true };
  }
}

async function displayOrder(): Promise<MobileDisplayOrder> {
  try {
    return normalizeDisplayOrder(await invoke<unknown>({ action: 'displayOrder' }));
  } catch {
    try {
      const saved = window.localStorage.getItem(ORDER_STORAGE_KEY);
      return saved ? normalizeDisplayOrder(JSON.parse(saved)) : EMPTY_DISPLAY_ORDER;
    } catch { return EMPTY_DISPLAY_ORDER; }
  }
}

async function setDisplayOrder(order: MobileDisplayOrder, content?: QuotaActivityContent): Promise<void> {
  const serialized = JSON.stringify(order);
  try { window.localStorage.setItem(ORDER_STORAGE_KEY, serialized); } catch { /* ignore private/restricted storage */ }
  try {
    await invoke<null>(content
      ? { action: 'setDisplayOrder', order: serialized, content: JSON.stringify(content) }
      : { action: 'setDisplayOrder', order: serialized });
  } catch { /* older iOS builds lack native order persistence */ }
}

export const desktop = {
  desktops,
  displayOrder,
  setDisplayOrder,
  activityStatus: async () => {
    const raw = await invoke<{ active: boolean; hidden: string[]; style?: unknown }>({ action: 'activityStatus' });
    return { active: raw.active, hidden: raw.hidden, style: normalizeActivityStyle(raw.style) };
  },
  endActivity: () => invoke<null>({ action: 'endActivity' }),
  setActivity: (hidden: string[], content: QuotaActivityContent, style: QuotaActivityStyle) =>
    invoke<null>({ action: 'setActivity', hidden: JSON.stringify(hidden), content: JSON.stringify(content), style }),
  setActivityPreferences: async (hidden: string[], style: QuotaActivityStyle, content: QuotaActivityContent, active: boolean) => {
    try {
      await invoke<null>({
        action: 'setActivityPreferences',
        hidden: JSON.stringify(hidden),
        style,
        content: JSON.stringify(content),
      });
    } catch (error) {
      // Older iOS builds lack `setActivityPreferences`; fall back to `setActivity` while active.
      if (active && content.providers.length > 0 && error instanceof Error && error.message === UNKNOWN_ACTION) {
        await invoke<null>({ action: 'setActivity', hidden: JSON.stringify(hidden), content: JSON.stringify(content), style });
        return;
      }
      throw error;
    }
  },
  scrollLock: (locked: boolean) => invoke<null>({ action: 'scrollLock', locked: locked ? 'true' : 'false' }).catch(() => null),
  scanSupported: () => invoke<boolean>({ action: 'scanSupported' }),
  scan: () => invoke<string | null>({ action: 'scan' }),
  pendingPairingLink: () => invoke<MobilePendingPairing | null>({ action: 'pendingPairingLink' }).catch(() => null),
  confirmPairingLink: (id: string) => invoke<{ snapshot: MobileSnapshot | null }>({ action: 'confirmPairingLink', id }),
  dismissPairingLink: (id: string) => invoke<null>({ action: 'dismissPairingLink', id }).catch(() => null),
  pair: (code: string) => invoke<{ snapshot: MobileSnapshot | null }>({ action: 'pair', code }),
  addDesktop: () => invoke<null>({ action: 'addDesktop' }),
  /** An empty id forgets the desktop in use. */
  forget: (id: string) => invoke<null>(id ? { action: 'forget', id } : { action: 'forget' }),
  reorder: async (ids: string[]) => ({ ...await invoke<Omit<MobileDesktops, 'legacy'>>({ action: 'reorder', ids: ids.join(',') }), legacy: false }),
  snapshot: (range: MobileRange) => invoke<MobileSnapshot>({ action: 'snapshot', range }),
  async useResetCredit(desktopId: string, accountId: string, grantId?: string): Promise<ResetCreditOutcome> {
    const request: MobileResetCreditRequest = { desktopId, accountId, grantId };
    const reply = await invoke<MobileResetCreditReply>({ action: 'useResetCredit', payload: JSON.stringify(request) }).catch((error: unknown) => {
      if (error instanceof Error && error.message === UNKNOWN_ACTION) throw new Error('Update Spillway on iPhone to use resets.');
      throw error;
    });
    if ('error' in reply) throw new Error(reply.error);
    return reply.outcome;
  },
  /** Syncs early-reset dismissals to the active desktop (and across linked instances). */
  async dismissEarlyResets(items: EarlyResetDismissalInput[]): Promise<EarlyResetDismissal[] | null> {
    const request: MobileDismissEarlyResetsRequest = { items };
    const reply = await invoke<MobileDismissEarlyResetsReply>({ action: 'dismissEarlyResets', payload: JSON.stringify(request) }).catch(() => null);
    return reply && 'dismissed' in reply ? reply.dismissed : null;
  },
  /** Links another Spillway to paired desktop `id`. A null link scans its QR code; resolves null when that is cancelled. */
  async linkSpillway(id: string, link: string | null): Promise<MobileLinkResult | null> {
    const reply = await invoke<MobileLinkReply | null>({ action: 'linkSpillway', id, ...(link === null ? {} : { link }) }).catch((error: unknown) => {
      if (error instanceof Error && error.message === UNKNOWN_ACTION) throw new Error('Update Spillway on iPhone to link others.');
      throw error;
    });
    if (reply && 'error' in reply) throw new Error(reply.error);
    return reply;
  },
  resume: () => invoke<MobileResume | null>({ action: 'resume' }).catch(() => null),
  chrome: (state: Chrome) => invoke<null>({ action: 'chrome', ...state }),
};
