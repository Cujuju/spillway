import { Menu, nativeImage, nativeTheme, Tray } from 'electron';
import { APP_NAME } from '@shared/app';
import { createHash } from 'node:crypto';
import { maskEmails } from '@shared/privacy';
import { appIconPath, shellIconPath } from './paths';
import { usePreferredAccount } from './preferredAccounts';
import { proxy } from './proxySupervisor';
import { requestQuit } from './quit';
import { getSettings, onSettingsChange } from './settingsStore';
import { usage } from './usagePoller';
import { showMainWindow } from './window';

export interface LimitTrayImage {
  id: string;
  /** PNG data URLs rendered by the renderer at 1x and 2x tray size. */
  png1x: string;
  png2x: string;
  tooltip: string;
}

/** macOS menu bar icons are about 18pt; Windows scales the source icon itself. */
const MENU_BAR_ICON_PT = 18;

/** The taskbar has its own theme, separate from the app theme (Windows "Choose your default Windows mode"). */
export const taskbarDark = () => nativeTheme.shouldUseDarkColorsForSystemIntegratedUI;

let appTray: Tray | null = null;
let appTooltip = APP_NAME;
const limitTrays = new Map<string, { tray: Tray; applied: LimitTrayImage }>();
let stopSettings: (() => void) | undefined;

/**
 * Stable per-icon GUID so Windows keeps its "always show" choice and macOS its menu bar spot.
 * Windows binds a GUID to one exe path, so the key includes it.
 */
function guidFor(id: string): string {
  const h = createHash('sha1').update(`spillway:${process.execPath.toLowerCase()}:${id}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function createTray(image: Electron.NativeImage, id: string): Tray {
  return process.platform === 'linux' ? new Tray(image) : new Tray(image, guidFor(id));
}

const choose = (provider: string, authIndex: string) =>
  void usePreferredAccount(provider, authIndex).catch((err: unknown) => console.error('[tray] use account failed:', err));

/** One "Use account" submenu per provider: Automatic, or an account the proxy prefers while it is available. */
function accountMenus(): Electron.MenuItemConstructorOptions[] {
  const { proxy: p, dashboard } = getSettings();
  const credentials = usage.latest()?.credentials.filter((c) => !c.disabled) ?? [];
  const providers = [...new Set(credentials.map((c) => c.provider))].sort();
  return providers.map((provider) => {
    const preferred = p.preferredAccounts[provider] ?? '';
    const accounts = credentials.filter((c) => c.provider === provider);
    return {
      label: providers.length > 1 ? `Use ${provider} account` : 'Use account',
      submenu: [
        { label: 'Automatic', type: 'radio', checked: !preferred, click: () => choose(provider, '') },
        { type: 'separator' },
        ...accounts.map((c): Electron.MenuItemConstructorOptions => ({
          // Menus show on screen, so they honour "Show emails" like the window does.
          label: dashboard.showEmails ? c.label : maskEmails(c.label),
          type: 'radio',
          checked: c.authIndex === preferred,
          click: () => choose(provider, c.authIndex),
        })),
      ],
    };
  });
}

function contextMenu(): Menu {
  const running = proxy.isRunning();
  const accounts = running ? accountMenus() : [];
  return Menu.buildFromTemplate([
    { label: `Open ${APP_NAME}`, click: showMainWindow },
    { type: 'separator' },
    { label: `Proxy: ${proxy.getStatus().state}`, enabled: false },
    running
      ? { label: 'Stop proxy', click: () => void proxy.stop() }
      : { label: 'Start proxy', click: () => void proxy.start() },
    { label: 'Restart proxy', enabled: running, click: () => void proxy.restart() },
    { label: 'Refresh usage', enabled: running, click: () => void usage.refresh(undefined, { reportError: true }).catch(() => undefined) },
    ...(accounts.length ? [{ type: 'separator' } as const, ...accounts] : []),
    { type: 'separator' },
    { label: `Restart ${APP_NAME}`, click: () => void requestQuit({ relaunch: true }) },
    { label: 'Quit', click: () => void requestQuit() },
  ]);
}

function attach(tray: Tray): void {
  tray.on('click', showMainWindow);
  // Linux StatusNotifierItem hosts display the registered menu without emitting right-click.
  if (process.platform === 'linux') tray.setContextMenu(contextMenu());
  else tray.on('right-click', () => tray.popUpContextMenu(contextMenu()));
}

function refreshLinuxMenus(): void {
  if (process.platform !== 'linux') return;
  appTray?.setContextMenu(contextMenu());
  for (const { tray } of limitTrays.values()) tray.setContextMenu(contextMenu());
}

function appTrayImage(): Electron.NativeImage {
  if (process.platform !== 'darwin') return nativeImage.createFromPath(shellIconPath());
  const source = nativeImage.createFromPath(appIconPath());
  const img = nativeImage.createEmpty();
  for (const scaleFactor of [1, 2]) {
    const px = MENU_BAR_ICON_PT * scaleFactor;
    img.addRepresentation({ scaleFactor, buffer: source.resize({ width: px, height: px, quality: 'best' }).toPNG() });
  }
  return img;
}

function syncAppTray(hasLimitTray: boolean): void {
  const { enabled, items, showAppIcon } = getSettings().trayIcons;
  if (!showAppIcon && enabled && items.length && hasLimitTray) {
    appTray?.destroy();
    appTray = null;
  } else if (!appTray) {
    appTray = createTray(appTrayImage(), 'app');
    appTray.setToolTip(appTooltip);
    attach(appTray);
  }
}

export function startTrays(): void {
  syncAppTray(false);
  stopSettings = onSettingsChange(() => {
    syncAppTray(limitTrays.size > 0);
    refreshLinuxMenus();
  });
  if (process.platform === 'linux') {
    usage.on('snapshot', refreshLinuxMenus);
    proxy.on('status', refreshLinuxMenus);
  }
}

export function setAppTrayTooltip(text: string): void {
  if (text === appTooltip) return;
  appTooltip = text;
  appTray?.setToolTip(text);
}

function imageOf(i: LimitTrayImage): Electron.NativeImage {
  const img = nativeImage.createEmpty();
  img.addRepresentation({ scaleFactor: 1, dataURL: i.png1x });
  img.addRepresentation({ scaleFactor: 2, dataURL: i.png2x });
  return img;
}

/** Creates, updates and removes limit icons to match exactly `images`. */
export function syncLimitTrays(images: LimitTrayImage[]): void {
  const wanted = new Set(images.map((i) => i.id));
  for (const i of images) {
    const existing = limitTrays.get(i.id);
    if (!existing) {
      const tray = createTray(imageOf(i), i.id);
      attach(tray);
      tray.setToolTip(i.tooltip);
      limitTrays.set(i.id, { tray, applied: { ...i } });
    } else {
      const { tray, applied } = existing;
      if (applied.png1x !== i.png1x || applied.png2x !== i.png2x) {
        tray.setImage(imageOf(i));
        applied.png1x = i.png1x;
        applied.png2x = i.png2x;
      }
      if (applied.tooltip !== i.tooltip) {
        tray.setToolTip(i.tooltip);
        applied.tooltip = i.tooltip;
      }
    }
  }
  // Keep an entry point at startup and through changes to the set of icons.
  syncAppTray(wanted.size > 0);
  for (const [id, { tray }] of limitTrays) {
    if (wanted.has(id)) continue;
    tray.destroy();
    limitTrays.delete(id);
  }
}

export function destroyTrays(): void {
  usage.off('snapshot', refreshLinuxMenus);
  proxy.off('status', refreshLinuxMenus);
  stopSettings?.();
  stopSettings = undefined;
  appTray?.destroy();
  appTray = null;
  for (const { tray } of limitTrays.values()) tray.destroy();
  limitTrays.clear();
}
