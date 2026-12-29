import { existsSync } from 'node:fs';
import path from 'node:path';
import { ACTIVITY_FILES, ActivityStorage } from './activityStorage';
import { AGENT_API_FILE } from '@shared/sessionUsage';
import { hostRuntime } from './runtime';

export const USER_CONFIG_NAME = 'config.user.yaml';

export const PROXY_EXE_NAME = process.platform === 'win32' ? 'cli-proxy-api.exe' : 'cli-proxy-api';

let storage: ActivityStorage | undefined;
export const activityStorage = () => storage ??= new ActivityStorage(appPaths.root);

export const appPaths = {
  get root() {
    return hostRuntime().userDataDir();
  },
  get settingsFile() {
    return path.join(this.root, 'settings.json');
  },
  /** Synced early-reset dismissals (earlyResetStore.ts). */
  get earlyResetsFile() {
    return path.join(this.root, 'early-resets.json');
  },
  /** Synced recent early-reset records retained past dismissal (earlyResetStore.ts). */
  get earlyResetHistoryFile() {
    return path.join(this.root, 'early-reset-history.json');
  },
  get secretsFile() {
    return path.join(this.root, 'secrets.bin');
  },
  /** Live Activity registrations and relay deliveries (liveActivityLog.ts); the previous file is kept beside it. */
  get liveActivityLogFile() {
    return path.join(this.root, 'live-activity.log');
  },
  get liveActivityPrevLogFile() {
    return path.join(this.root, 'live-activity.prev.log');
  },
  get historyFile() {
    return path.join(activityStorage().directory, ACTIVITY_FILES.history);
  },
  get windowSummariesFile() {
    return path.join(activityStorage().directory, ACTIVITY_FILES.summaries);
  },
  get observedSpansFile() {
    return path.join(activityStorage().directory, ACTIVITY_FILES.observed);
  },
  /** Reset-credit balance changes and spends (resetCreditLog.ts). */
  get resetCreditLogFile() {
    return path.join(activityStorage().directory, ACTIVITY_FILES.resetCredits);
  },
  /** Encrypted request log and daily totals (activityDb.ts). */
  get activityDb() {
    return path.join(activityStorage().directory, ACTIVITY_FILES.database);
  },
  /** Pre-database per-day request files; imported once, then deleted. */
  get legacyActivityDir() {
    return path.join(activityStorage().directory, ACTIVITY_FILES.legacy);
  },
  /** Downloaded and staged updates; the updater owns and clears it. */
  get updatesDir() {
    return path.join(this.root, 'updates');
  },
  /** Last downloaded LiteLLM price catalog (priceCatalog.ts). */
  get priceCatalogFile() {
    return path.join(this.root, 'price-catalog.json');
  },
  /** Loopback agent API's address and per-launch token (agentApi.ts). */
  get agentApiFile() {
    return path.join(this.root, AGENT_API_FILE);
  },
  get windowStateFile() {
    return path.join(this.root, 'window-state.json');
  },
  get proxyDir() {
    return path.join(this.root, 'proxy');
  },
  /** Content-addressed staged proxy runtime binaries (`<sha256>/<exe>`). */
  get proxyRuntimeDir() {
    return path.join(this.proxyDir, 'runtime');
  },
  /** Encrypted pending handoff lease written on update/restart and consumed on startup. */
  get proxyHandoffFile() {
    return path.join(this.proxyDir, 'handoff.json');
  },
  /** Where the headless web server listens, for the CLI (headlessAccess.ts). */
  get webEndpointFile() {
    return path.join(this.root, 'web-endpoint.json');
  },
  /** The linking code on show, for the CLI (headlessAccess.ts). */
  get webPairingFile() {
    return path.join(this.root, 'web-pairing.json');
  },
  /** Unspent one-time sign-in codes (webLoginCodes.ts). */
  get webLoginCodesDir() {
    return path.join(this.root, 'web-login-codes');
  },
  /** Loopback dev-launcher control endpoint (unpackaged dev builds only). */
  get devControlFile() {
    return path.join(this.root, 'dev-control.json');
  },
  get proxyConfigFile() {
    return path.join(this.proxyDir, 'config.yaml');
  },
  /** User overlay merged under the app-owned keys; see proxyConfig.ts. */
  get proxyUserConfigFile() {
    return path.join(this.proxyDir, USER_CONFIG_NAME);
  },
  get authDir() {
    return path.join(this.proxyDir, 'auths');
  },
  get proxyLogFile() {
    return path.join(this.captureDir, 'proxy.log');
  },
  get proxyErrLogFile() {
    return path.join(this.captureDir, 'proxy.err.log');
  },
  get proxyAppLogFile() {
    return path.join(this.captureDir, 'supervisor.log');
  },
  get captureDir() {
    return path.join(activityStorage().directory, ACTIVITY_FILES.proxy);
  },
};

/**
 * The bundled proxy binary. electron-builder copies resources/bin/<platform>-<arch> to bin in a packaged app;
 * dev reads the repo folder for this machine (scripts/build-proxy.mjs writes it).
 */
function bundledBinaryPath(name: string): string {
  const rt = hostRuntime();
  const base = rt.isPackaged()
    ? path.join(rt.resourcesPath(), 'bin')
    : path.join(rt.appPath(), 'resources', 'bin', `${process.platform}-${process.arch}`);
  return path.join(base, name);
}

export const bundledProxyPath = () => bundledBinaryPath(PROXY_EXE_NAME);
export const bundledTailcatPath = () => bundledBinaryPath(process.platform === 'win32' ? 'spillway-tailcat.exe' : 'spillway-tailcat');

/** Resolves the configured override, else the bundled binary; null when neither exists. */
export function resolveProxyExecutable(override: string): string | null {
  const candidate = override.trim() || bundledProxyPath();
  return existsSync(candidate) ? candidate : null;
}

const resourcePath = (file: string) => {
  const rt = hostRuntime();
  return rt.isPackaged() ? path.join(rt.resourcesPath(), file) : path.join(rt.appPath(), 'resources', file);
};

/** 256 px PNG: notifications, Linux tray and the macOS menu bar. */
export const appIconPath = () => resourcePath('icon.png');

/** Window and tray icon. Windows gets the .ico: its pre-resampled 16-32 px sizes are sharper than Electron scaling the 256 px PNG. */
export const shellIconPath = () => resourcePath(process.platform === 'win32' ? 'icon.ico' : 'icon.png');

/** Directory holding the self-contained boot splash assets. */
export const splashDirPath = () => resourcePath('splash');
