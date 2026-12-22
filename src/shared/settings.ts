/** Normalize untrusted stored settings and detect proxy configuration changes. */
import { normalizeCanary } from './canary';
import { normalizeActivityBoard } from './activityBoard';
import { normalizeThinkingBoard } from './thinkingBoard';
import { parsePlanAccountAliasKey } from './planValue';
import { DEFAULT_NOTICE_CONFIG, normalizeNoticeConfig } from '@cujuju/electron-notices';
import { THEME_CHOICES } from './themes';
import { UPDATE_CHANNELS } from './updateFeed';
import { MINUTES_PER_DAY, normalizeWindowStart } from './windowStartSettings';
import { normalizeActivityRelayUrl } from './mobileQuotaActivity';
import {
  DEFAULT_SETTINGS, DEFAULT_TRAY_LOOK, HOURS_PER_DAY, UPDATE_INSTALL_MODES,
  type ApiKeyOrder, type AppSettings, type RoutingStrategy, type ServerErrorAction,
  type TrayIconFill, type TrayIconLook, type TrayIconScope, type TrayIconShape, type TrayIconSpec,
} from './settingsSchema';

export { DEFAULT_PROXY_PORT, DEFAULT_SETTINGS, DEFAULT_TRAY_LOOK, DEFAULT_UPDATE_INSTALL_MINUTE, DEFAULT_USAGE_LOOKUP_SETTLE_SECONDS, UPDATE_INSTALL_MODES } from './settingsSchema';
export type {
  ApiKeyOrder, AppSettings, RoutingStrategy, ServerErrorAction, TrayIconFill, TrayIconLook,
  TrayIconScope, TrayIconShape, TrayIconSpec, TrayIconValue, UpdateInstallMode,
} from './settingsSchema';

const MIN_USER_PORT = 1024;
const MAX_PORT = 65535;
/** Faster polling than this only re-reads the same cached headers. */
const MIN_REFRESH_SECONDS = 15;
const MAX_REFRESH_SECONDS = 3600;
/** Two weeks: history keeps 14 days, so a longer forecast outruns its evidence. */
const MAX_FORECAST_HOURS = 14 * HOURS_PER_DAY;
const MAX_LOOKBACK_HOURS = 168;
const MAX_AFFINITY_MINUTES = 24 * 60;
const MAX_FIRST_BYTE_TIMEOUT_SECONDS = 600;
/** Beyond the proxy's 15-minute lookup age, the scheduled lookup comes first, so a longer delay never fires. */
const MAX_USAGE_LOOKUP_SETTLE_SECONDS = 900;
const MAX_ACTIVITY_RETENTION_DAYS = 365;

const STRATEGIES: readonly RoutingStrategy[] = ['soonest-reset', 'fill-first', 'round-robin', 'weighted-round-robin'];
const API_KEY_ORDERS: readonly ApiKeyOrder[] = ['first', 'last'];
const SERVER_ERROR_ACTIONS: readonly ServerErrorAction[] = ['stay', 'switch'];
const SCOPES: readonly TrayIconScope[] = ['active', 'pool', 'lowest', 'account'];
const SORTS = ['reset', 'usage', 'name'] as const;
const SHAPES: readonly TrayIconShape[] = ['square', 'rounded', 'circle', 'none'];
const FILLS: readonly TrayIconFill[] = ['outline', 'filled'];
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
const int = (v: unknown, d: number, min: number, max: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : d;
const pick = <T extends string>(v: unknown, allowed: readonly T[], d: T): T =>
  typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : d;
const str = (v: unknown, d: string) => (typeof v === 'string' ? v : d);
const hexColor = (v: unknown): string | null => (typeof v === 'string' && HEX_COLOR.test(v) ? v.toLowerCase() : null);
const stringRecord = (v: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(obj(v)).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1] !== ''));
const normalizePlanPrices = (v: unknown): Record<string, number> =>
  Object.fromEntries(Object.entries(obj(v)).filter((e): e is [string, number] =>
    typeof e[1] === 'number' && Number.isFinite(e[1]) && e[1] >= 0));
const normalizePlanAccountAliases = (v: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(obj(v)).filter((e): e is [string, string] =>
    typeof e[1] === 'string' && e[1].length > 0 && parsePlanAccountAliasKey(e[0]) !== null));

function normalizeTrayItem(v: unknown): TrayIconSpec | null {
  const o = obj(v);
  if (typeof o.provider !== 'string' || typeof o.windowKey !== 'string' || !o.provider || !o.windowKey) return null;
  const scope = pick(o.scope, SCOPES, 'active');
  if (scope === 'account' && typeof o.credentialId !== 'string') return null;
  const id = typeof o.id === 'string' && o.id ? o.id : `${o.provider}-${o.windowKey}-${scope}`;
  const l = obj(o.look);
  const look: TrayIconLook = {
    shape: pick(l.shape, SHAPES, DEFAULT_TRAY_LOOK.shape),
    fill: pick(l.fill, FILLS, DEFAULT_TRAY_LOOK.fill),
    color: hexColor(l.color),
  };
  return { id, provider: o.provider, windowKey: o.windowKey, scope, ...(scope === 'account' ? { credentialId: o.credentialId as string } : {}), look };
}

/** Rebuilds settings from stored JSON, dropping invalid values for their defaults. */
export function normalizeSettings(raw: unknown): AppSettings {
  const d = DEFAULT_SETTINGS;
  const r = obj(raw);
  const g = obj(r.general), p = obj(r.proxy), db = obj(r.dashboard), t = obj(r.trayIcons), n = obj(r.notifications), u = obj(r.updates);
  const a = obj(r.activity), m = obj(r.mobile), w = obj(r.webAccess);
  const warn = int(t.warnAtPercentUsed, d.trayIcons.warnAtPercentUsed, 1, 99);
  return {
    general: {
      launchAtLogin: bool(g.launchAtLogin, d.general.launchAtLogin),
      startMinimized: bool(g.startMinimized, d.general.startMinimized),
      closeToTray: bool(g.closeToTray, d.general.closeToTray),
      minimizeToTray: bool(g.minimizeToTray, d.general.minimizeToTray),
      theme: pick(g.theme, THEME_CHOICES, d.general.theme),
      confirmQuit: bool(g.confirmQuit, d.general.confirmQuit),
      sidebarCollapsed: bool(g.sidebarCollapsed, d.general.sidebarCollapsed),
    },
    proxy: {
      autoStart: bool(p.autoStart, d.proxy.autoStart),
      port: int(p.port, d.proxy.port, MIN_USER_PORT, MAX_PORT),
      allowLan: bool(p.allowLan, d.proxy.allowLan),
      strategy: pick(p.strategy, STRATEGIES, d.proxy.strategy),
      apiKeyOrder: pick(p.apiKeyOrder, API_KEY_ORDERS, d.proxy.apiKeyOrder),
      sessionAffinity: bool(p.sessionAffinity, d.proxy.sessionAffinity),
      sessionAffinityTtlMinutes: int(p.sessionAffinityTtlMinutes, d.proxy.sessionAffinityTtlMinutes, 1, MAX_AFFINITY_MINUTES),
      sessionHoldMinutes: int(p.sessionHoldMinutes, d.proxy.sessionHoldMinutes, 0, MAX_AFFINITY_MINUTES),
      serverErrors: pick(p.serverErrors, SERVER_ERROR_ACTIONS, d.proxy.serverErrors),
      executablePath: str(p.executablePath, d.proxy.executablePath),
      restartOnCrash: bool(p.restartOnCrash, d.proxy.restartOnCrash),
      firstByteTimeoutSeconds: int(p.firstByteTimeoutSeconds, d.proxy.firstByteTimeoutSeconds, 0, MAX_FIRST_BYTE_TIMEOUT_SECONDS),
      usageLookupSettleSeconds: int(p.usageLookupSettleSeconds, d.proxy.usageLookupSettleSeconds, 0, MAX_USAGE_LOOKUP_SETTLE_SECONDS),
      requestLog: bool(p.requestLog, d.proxy.requestLog),
      clientDrift: pick(p.clientDrift, ['warn', 'reapply'] as const, d.proxy.clientDrift),
      preferredAccounts: stringRecord(p.preferredAccounts),
    },
    canary: normalizeCanary(r.canary),
    windowStart: normalizeWindowStart(r.windowStart),
    dashboard: {
      refreshIntervalSeconds: int(db.refreshIntervalSeconds, d.dashboard.refreshIntervalSeconds, MIN_REFRESH_SECONDS, MAX_REFRESH_SECONDS),
      showEmails: bool(db.showEmails, d.dashboard.showEmails),
      // Older settings stored whole days as `forecastDays`.
      forecastHours: int(db.forecastHours ?? (typeof db.forecastDays === 'number' ? db.forecastDays * HOURS_PER_DAY : undefined), d.dashboard.forecastHours, 1, MAX_FORECAST_HOURS),
      drainLookbackHours: int(db.drainLookbackHours, d.dashboard.drainLookbackHours, 1, MAX_LOOKBACK_HOURS),
      accountSort: pick(db.accountSort, SORTS, d.dashboard.accountSort),
    },
    trayIcons: {
      enabled: bool(t.enabled, d.trayIcons.enabled),
      showAppIcon: bool(t.showAppIcon, d.trayIcons.showAppIcon),
      value: pick(t.value, ['remaining', 'used'] as const, d.trayIcons.value),
      warnColorEnabled: bool(t.warnColorEnabled, d.trayIcons.warnColorEnabled),
      criticalColorEnabled: bool(t.criticalColorEnabled, d.trayIcons.criticalColorEnabled),
      warnAtPercentUsed: warn,
      criticalAtPercentUsed: int(t.criticalAtPercentUsed, d.trayIcons.criticalAtPercentUsed, warn + 1, 100),
      items: Array.isArray(t.items)
        ? t.items.map(normalizeTrayItem).filter((i): i is TrayIconSpec => i !== null)
        : d.trayIcons.items,
      savedColors: Array.isArray(t.savedColors) ? t.savedColors.map(hexColor).filter((c): c is string => c !== null) : [],
    },
    notifications: {
      limitHit: bool(n.limitHit, d.notifications.limitHit),
      limitReset: bool(n.limitReset, d.notifications.limitReset),
      accountSwitched: bool(n.accountSwitched, d.notifications.accountSwitched),
      proxyCrashed: bool(n.proxyCrashed, d.notifications.proxyCrashed),
      ...normalizeNoticeConfig({ ...n, delivery: n.delivery === 'spillway' ? 'overlay' : n.delivery }, { ...DEFAULT_NOTICE_CONFIG, ...d.notifications }),
    },
    updates: {
      autoCheck: bool(u.autoCheck, d.updates.autoCheck),
      autoInstall: pick(u.autoInstall, UPDATE_INSTALL_MODES, d.updates.autoInstall),
      installMinute: int(u.installMinute, d.updates.installMinute, 0, MINUTES_PER_DAY - 1),
      channel: pick(u.channel, UPDATE_CHANNELS, d.updates.channel),
    },
    activity: {
      zipCode: typeof a.zipCode === 'string' && /^\d{5}$/.test(a.zipCode.trim()) ? a.zipCode.trim() : '',
      retentionDays: int(a.retentionDays, d.activity.retentionDays, 1, MAX_ACTIVITY_RETENTION_DAYS),
      board: normalizeActivityBoard(a.board),
      compareBaseline: typeof a.compareBaseline === 'string' ? a.compareBaseline : null,
      thinkingBoard: normalizeThinkingBoard(a.thinkingBoard),
      planPrices: normalizePlanPrices(a.planPrices),
      planAccountAliases: normalizePlanAccountAliases(a.planAccountAliases),
    },
    mobile: {
      activityRelayUrl: normalizeActivityRelayUrl(m.activityRelayUrl) ?? d.mobile.activityRelayUrl,
    },
    webAccess: {
      enabled: bool(w.enabled, d.webAccess.enabled),
      lan: bool(w.lan, d.webAccess.lan),
      discover: bool(w.discover, d.webAccess.discover),
    },
  };
}

/** Settings written to config.yaml that a running proxy reloads live. */
export function proxyConfigChanged(a: AppSettings, b: AppSettings): boolean {
  return a.proxy.strategy !== b.proxy.strategy || a.proxy.apiKeyOrder !== b.proxy.apiKeyOrder || a.proxy.sessionAffinity !== b.proxy.sessionAffinity ||
    a.proxy.sessionAffinityTtlMinutes !== b.proxy.sessionAffinityTtlMinutes || a.proxy.firstByteTimeoutSeconds !== b.proxy.firstByteTimeoutSeconds ||
    a.proxy.serverErrors !== b.proxy.serverErrors || a.proxy.requestLog !== b.proxy.requestLog ||
    a.proxy.sessionHoldMinutes !== b.proxy.sessionHoldMinutes || a.proxy.usageLookupSettleSeconds !== b.proxy.usageLookupSettleSeconds;
}

/** Settings whose change requires the proxy to be restarted to take effect. */
export function proxyRestartNeeded(a: AppSettings, b: AppSettings): boolean {
  return a.proxy.port !== b.proxy.port || a.proxy.allowLan !== b.proxy.allowLan || a.proxy.executablePath !== b.proxy.executablePath;
}
