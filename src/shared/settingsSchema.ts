/** App settings and their defaults. */
import { DEFAULT_CANARY, type CanarySettings } from './canary';
import { IS_DEV_BUILD } from './app';
import { DEFAULT_ACTIVITY_BOARD, type ActivityBoard } from './activityBoard';
import { DEFAULT_THINKING_BOARD, type ThinkingBoard } from './thinkingBoard';
import { DEFAULT_NOTICE_CONFIG, type NoticeConfig, type NoticeDelivery, type NoticeStyle } from '@cujuju/electron-notices';
import type { UpdateChannel } from './updateFeed';
import { DEFAULT_WINDOW_START, MINUTES_PER_HOUR, type WindowStartSettings } from './windowStartSettings';
import { DEFAULT_ACTIVITY_RELAY_URL } from './mobileQuotaActivity';

export type RoutingStrategy = 'soonest-reset' | 'fill-first' | 'round-robin' | 'weighted-round-robin';
/** Whether API keys are routed to before or after subscription logins. */
export type ApiKeyOrder = 'first' | 'last';
/** What a provider server error (overload, 5xx, dropped connection) does: stay on the account or switch to another. */
export type ServerErrorAction = 'stay' | 'switch';
export type TrayIconScope = 'active' | 'pool' | 'lowest' | 'account';
export type TrayIconValue = 'remaining' | 'used';
/** 'none' draws the digits alone. */
export type TrayIconShape = 'square' | 'rounded' | 'circle' | 'none';
export type TrayIconFill = 'outline' | 'filled';

/** When a downloaded update installs. */
export const UPDATE_INSTALL_MODES = ['off', 'now', 'scheduled', 'restart'] as const;
export type UpdateInstallMode = (typeof UPDATE_INSTALL_MODES)[number];
/** Quiet overnight install time, in local minutes after midnight. */
export const DEFAULT_UPDATE_INSTALL_MINUTE = 3 * MINUTES_PER_HOUR;

/** How one tray icon is drawn, so icons for different limits look different. */
export interface TrayIconLook {
  shape: TrayIconShape;
  fill: TrayIconFill;
  /** Lowercase #rrggbb; null uses the provider colour. */
  color: string | null;
}

export const DEFAULT_TRAY_LOOK: TrayIconLook = { shape: 'square', fill: 'outline', color: null };

export interface TrayIconSpec {
  id: string;
  provider: string;
  windowKey: string;
  scope: TrayIconScope;
  /** Set when scope is 'account'. */
  credentialId?: string;
  look: TrayIconLook;
}

export interface AppSettings {
  general: {
    launchAtLogin: boolean;
    startMinimized: boolean;
    closeToTray: boolean;
    minimizeToTray: boolean;
    /** 'system' or a theme id from themes.ts. */
    theme: string;
    confirmQuit: boolean;
    /** Sidebar shows icons only. */
    sidebarCollapsed: boolean;
  };
  proxy: {
    autoStart: boolean;
    port: number;
    allowLan: boolean;
    strategy: RoutingStrategy;
    apiKeyOrder: ApiKeyOrder;
    sessionAffinity: boolean;
    sessionAffinityTtlMinutes: number;
    /** A conversation waits this long at most for its spent account's reset instead of moving; 0 = never. */
    sessionHoldMinutes: number;
    /** Empty = bundled binary. */
    executablePath: string;
    restartOnCrash: boolean;
    serverErrors: ServerErrorAction;
    /** Cancel an upstream stream that sends nothing for this long, then treat it as a server error; 0 = never. */
    firstByteTimeoutSeconds: number;
    /** Minimum lookup interval for a Claude account with new traffic; 0 = only the proxy's 15-minute schedule and Refresh. */
    usageLookupSettleSeconds: number;
    /** Proxy writes every request and response, prompts included, to its logs folder. */
    requestLog: boolean;
    clientDrift: 'warn' | 'reapply';
    /** Tray "Use account" override: provider → auth_index the proxy prefers while it is available. */
    preferredAccounts: Record<string, string>;
  };
  canary: CanarySettings;
  windowStart: WindowStartSettings;
  dashboard: {
    refreshIntervalSeconds: number;
    showEmails: boolean;
    forecastHours: number;
    drainLookbackHours: number;
    accountSort: 'reset' | 'usage' | 'name';
  };
  trayIcons: {
    enabled: boolean;
    showAppIcon: boolean;
    value: TrayIconValue;
    warnColorEnabled: boolean;
    criticalColorEnabled: boolean;
    warnAtPercentUsed: number;
    criticalAtPercentUsed: number;
    items: TrayIconSpec[];
    /** The colour picker's saved custom colours, shared by every icon. */
    savedColors: string[];
  };
  notifications: {
    limitHit: boolean;
    limitReset: boolean;
    accountSwitched: boolean;
    proxyCrashed: boolean;
    /** Spillway's overlay, the OS notification, or both. */
    delivery: NoticeDelivery;
    style: NoticeStyle;
    /** Top drip keeps a resting lip at the top edge between notices. */
    dripLip: NoticeConfig['dripLip'];
    /** Console: most lines shown at once. */
    consoleLines: NoticeConfig['consoleLines'];
  };
  updates: {
    /** Check for a new release at start and periodically. */
    autoCheck: boolean;
    /** Off keeps downloads and installs manual; other modes download when found. */
    autoInstall: UpdateInstallMode;
    /** Local minutes after midnight for scheduled installs. */
    installMinute: number;
    /** Nightly also takes prereleases, built on each push; stable takes promoted ones only. */
    channel: UpdateChannel;
  };
  activity: {
    /** Days of per-request logs kept on disk; daily totals are kept until cleared. */
    retentionDays: number;
    /** Optional Census ZCTA for Rhythm sunrise and sunset. */
    zipCode: string;
    /** The Overview's chart tiles. */
    board: ActivityBoard;
    /** Compare's baseline column (comboKey); null, or a combination not shown, uses the first. */
    compareBaseline: string | null;
    /** Activity → Thinking's tiles. */
    thinkingBoard: ThinkingBoard;
    /** Monthly USD price overrides by credential ID. */
    planPrices: Record<string, number>;
    /** Manual ClickHouse account mappings: planAccountAliasKey(sourceId, provider, authIndex) → local credential ID or PLAN_ALIAS_IGNORE. */
    planAccountAliases: Record<string, string>;
  };
  mobile: {
    /** HTTPS relay endpoint that signs Apple Push updates for iPhone Live Activities. */
    activityRelayUrl: string;
  };
  /** The desktop app's web API, which linked Spillways control it through; headless always serves it. */
  webAccess: {
    enabled: boolean;
    /** Also listens on the local network, encrypted; otherwise only this machine and Tailscale can connect. */
    lan: boolean;
    /** Looks for other Spillways on the local network, and lets them find this one while `enabled` and `lan` are on. */
    discover: boolean;
  };
}

/** Proxy default port, matching upstream config.example.yaml. */
export const DEFAULT_PROXY_PORT = 8317;
export const HOURS_PER_DAY = 24;
/** Claude streams begin with message_start within seconds; 90 s also covers very long prompts. */
const DEFAULT_FIRST_BYTE_TIMEOUT_SECONDS = 90;
/** The chosen pause marks a finished turn; longer gaps within a turn cost one extra lookup. */
export const DEFAULT_USAGE_LOOKUP_SETTLE_SECONDS = 60;
/** Five weeks: whole weeks, room for Drift's 21-day window. */
const DEFAULT_ACTIVITY_RETENTION_DAYS = 35;

export const DEFAULT_SETTINGS: AppSettings = {
  general: {
    // Off in the dev build: it shares production's proxy port, so only one should start at login.
    launchAtLogin: !IS_DEV_BUILD,
    startMinimized: true,
    closeToTray: true,
    minimizeToTray: false,
    theme: 'dracula',
    confirmQuit: false,
    sidebarCollapsed: false,
  },
  proxy: {
    autoStart: true,
    port: DEFAULT_PROXY_PORT,
    allowLan: false,
    strategy: 'soonest-reset',
    // Subscriptions are prepaid; API keys bill per request.
    apiKeyOrder: 'last',
    sessionAffinity: true,
    // Upstream default session-affinity-ttl is 1h.
    sessionAffinityTtlMinutes: 60,
    // Off keeps moving a limited conversation at once, as before the setting existed.
    sessionHoldMinutes: 0,
    // Every account reaches the same provider servers, so switching on a server error only loses the prompt cache.
    serverErrors: 'stay',
    executablePath: '',
    restartOnCrash: true,
    firstByteTimeoutSeconds: DEFAULT_FIRST_BYTE_TIMEOUT_SECONDS,
    usageLookupSettleSeconds: DEFAULT_USAGE_LOOKUP_SETTLE_SECONDS,
    // Off: full request logs hold prompts and grow quickly. Failed requests are logged regardless.
    requestLog: false,
    clientDrift: 'warn',
    preferredAccounts: {},
  },
  canary: DEFAULT_CANARY,
  windowStart: DEFAULT_WINDOW_START,
  dashboard: {
    refreshIntervalSeconds: 60,
    showEmails: false,
    forecastHours: 3 * HOURS_PER_DAY,
    drainLookbackHours: 24,
    accountSort: 'reset',
  },
  trayIcons: {
    enabled: true,
    showAppIcon: true,
    value: 'remaining',
    warnColorEnabled: true,
    criticalColorEnabled: true,
    warnAtPercentUsed: 75,
    criticalAtPercentUsed: 90,
    items: [
      { id: 'claude-five_hour-active', provider: 'claude', windowKey: 'five_hour', scope: 'active', look: DEFAULT_TRAY_LOOK },
      // A different shape so the two Claude windows are tellable apart out of the box.
      { id: 'claude-seven_day-pool', provider: 'claude', windowKey: 'seven_day', scope: 'pool', look: { ...DEFAULT_TRAY_LOOK, shape: 'circle' } },
    ],
    savedColors: [],
  },
  notifications: {
    limitHit: true,
    limitReset: true,
    accountSwitched: false,
    proxyCrashed: true,
    ...DEFAULT_NOTICE_CONFIG,
  },
  updates: {
    autoCheck: true,
    autoInstall: 'off',
    installMinute: DEFAULT_UPDATE_INSTALL_MINUTE,
    channel: 'stable',
  },
  activity: {
    retentionDays: DEFAULT_ACTIVITY_RETENTION_DAYS,
    zipCode: '',
    board: DEFAULT_ACTIVITY_BOARD,
    compareBaseline: null,
    thinkingBoard: DEFAULT_THINKING_BOARD,
    planPrices: {},
    planAccountAliases: {},
  },
  mobile: {
    activityRelayUrl: DEFAULT_ACTIVITY_RELAY_URL,
  },
  webAccess: {
    enabled: false,
    lan: false,
    discover: false,
  },
};
