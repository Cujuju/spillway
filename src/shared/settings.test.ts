import { describe, expect, it } from 'vitest';
import { MAX_CONSOLE_LINES, MIN_CONSOLE_LINES } from '@cujuju/electron-notices';
import { noticeDelivery, noticeView } from './notice';
import { DEFAULT_SETTINGS, DEFAULT_TRAY_LOOK, DEFAULT_UPDATE_INSTALL_MINUTE, UPDATE_INSTALL_MODES, normalizeSettings, proxyConfigChanged } from './settings';
import { THINKING_BOARD_VERSION } from './thinkingBoard';

describe('normalizeSettings', () => {
  it('validates notification delivery, style and console lines', () => {
    expect(normalizeSettings({}).notifications).toMatchObject({ delivery: 'overlay', style: 'tray', dripLip: false, consoleLines: 3 });
    const bad = normalizeSettings({ notifications: { delivery: 'toast', style: 'waterline', dripLip: 'yes', consoleLines: 1 } }).notifications;
    expect(bad).toMatchObject({ delivery: 'overlay', style: 'tray', dripLip: false, consoleLines: MIN_CONSOLE_LINES });
    expect(normalizeSettings({ notifications: { consoleLines: 40 } }).notifications.consoleLines).toBe(MAX_CONSOLE_LINES);
    expect(normalizeSettings({ notifications: { delivery: 'both', style: 'drip', dripLip: true } }).notifications).toMatchObject({ delivery: 'both', style: 'drip', dripLip: true });
  });

  it('delivers through system notifications where the overlay is unsupported, keeping the saved choice', () => {
    const both = normalizeSettings({ notifications: { delivery: 'both', style: 'drip', dripLip: true } });
    expect(noticeDelivery(both, true)).toBe('both');
    expect(noticeDelivery(both, false)).toBe('system');
    // A drip lip opens the overlay window by itself, so the view must carry the effective delivery too.
    expect(noticeView(both, false, false).config.delivery).toBe('system');
    expect(both.notifications.delivery).toBe('both');
  });

  it('keeps linking on or off from settings that split it into three switches', () => {
    const saved = (enabled: boolean, lan: boolean) => normalizeSettings({ webAccess: { enabled, lan, discover: true } }).webAccess;
    expect(saved(true, false)).toEqual({ enabled: true });
    expect(saved(false, true)).toEqual({ enabled: false });
  });

  it('defaults and validates the optional Rhythm ZIP format', () => {
    expect(normalizeSettings({}).activity.zipCode).toBe('');
    expect(normalizeSettings({ activity: { zipCode: ' 00601 ' } }).activity.zipCode).toBe('00601');
    for (const zipCode of [12345, '1234', '123456', 'abcde']) {
      expect(normalizeSettings({ activity: { zipCode } }).activity.zipCode).toBe('');
    }
  });

  it('keeps a non-empty setting only on kinds and alternatives panels', () => {
    const thinkingBoard = {
      version: THINKING_BOARD_VERSION,
      tiles: null,
      panels: {
        kinds: { kind: 'kinds', setting: 'high' },
        alternatives: { kind: 'alternatives', setting: 'medium' },
        verdict: { kind: 'verdict', rank: 0, setting: 'high' },
        nonString: { kind: 'kinds', setting: 1 },
        empty: { kind: 'alternatives', setting: '' },
      },
    };
    expect(normalizeSettings({ activity: { thinkingBoard } }).activity.thinkingBoard.panels).toStrictEqual({
      kinds: { kind: 'kinds', setting: 'high' },
      alternatives: { kind: 'alternatives', setting: 'medium' },
      verdict: { kind: 'verdict', rank: 0 },
      nonString: { kind: 'kinds' },
      empty: { kind: 'alternatives' },
    });
  });

  it('keeps only finite non-negative monthly plan price overrides', () => {
    expect(normalizeSettings({}).activity.planPrices).toEqual({});
    const planPrices = { paid: 12.50, free: 0, negative: -1, text: '20', infinite: Infinity, invalid: NaN };
    expect(normalizeSettings({ activity: { planPrices } }).activity.planPrices).toEqual({ paid: 12.50, free: 0 });
  });

  it('keeps only well-formed ClickHouse plan account aliases', () => {
    expect(normalizeSettings({}).activity.planAccountAliases).toEqual({});
    const validKey = JSON.stringify(['src-1', 'claude', 'auth-1']);
    const validDigestKey = JSON.stringify(['src-1', 'claude', 'auth-1', 'deadbeef']);
    const planAccountAliases = {
      [validKey]: 'cred-1',
      [validDigestKey]: 'cred-2',
      badJson: 'cred-1',
      [JSON.stringify(['src-1', 'claude'])]: 'cred-1',
      [JSON.stringify(['src-1', 'claude', 'auth-1', ''])]: 'cred-1',
      [JSON.stringify(['', 'claude', 'auth-1'])]: 'cred-1',
      [JSON.stringify(['src-2', 'codex', 'auth-2'])]: '',
    };
    expect(normalizeSettings({ activity: { planAccountAliases } }).activity.planAccountAliases).toEqual({
      [validKey]: 'cred-1',
      [validDigestKey]: 'cred-2',
    });
  });

  it('keeps only non-empty string account overrides', () => {
    const s = normalizeSettings({ proxy: { preferredAccounts: { claude: 'abc', codex: '', devin: 3 } } });
    expect(s.proxy.preferredAccounts).toEqual({ claude: 'abc' });
  });

  it('clamps the first-byte timeout and allows 0 (off)', () => {
    expect(normalizeSettings({ proxy: { firstByteTimeoutSeconds: 0 } }).proxy.firstByteTimeoutSeconds).toBe(0);
    expect(normalizeSettings({ proxy: { firstByteTimeoutSeconds: 99_999 } }).proxy.firstByteTimeoutSeconds).toBe(600);
    expect(normalizeSettings({}).proxy.firstByteTimeoutSeconds).toBe(DEFAULT_SETTINGS.proxy.firstByteTimeoutSeconds);
  });

  it('clamps the usage lookup settle delay and allows 0 (off)', () => {
    expect(normalizeSettings({ proxy: { usageLookupSettleSeconds: 0 } }).proxy.usageLookupSettleSeconds).toBe(0);
    expect(normalizeSettings({ proxy: { usageLookupSettleSeconds: 99_999 } }).proxy.usageLookupSettleSeconds).toBe(900);
    expect(normalizeSettings({}).proxy.usageLookupSettleSeconds).toBe(60);
  });

  it('keeps a valid tray icon look and resets invalid parts to the default', () => {
    const item = (look: unknown) => normalizeSettings({ trayIcons: { items: [{ provider: 'claude', windowKey: 'five_hour', look }] } }).trayIcons.items[0]!.look;
    expect(item({ shape: 'circle', fill: 'filled', color: '#AABBCC' })).toEqual({ shape: 'circle', fill: 'filled', color: '#aabbcc' });
    expect(item({ shape: 'rounded', fill: 'outline', color: null }).shape).toBe('rounded');
    expect(item({ shape: 'hexagon', fill: 'glow', color: 'red' })).toEqual(DEFAULT_TRAY_LOOK);
    expect(item(undefined)).toEqual(DEFAULT_TRAY_LOOK);
  });

  it('keeps only #rrggbb saved colours', () => {
    expect(normalizeSettings({ trayIcons: { savedColors: ['#112233', '#12345678', 4, 'blue'] } }).trayIcons.savedColors).toEqual(['#112233']);
  });

  it('defaults the sidebar expanded and keeps a stored choice', () => {
    expect(normalizeSettings({}).general.sidebarCollapsed).toBe(false);
    expect(normalizeSettings({ general: { sidebarCollapsed: true } }).general.sidebarCollapsed).toBe(true);
    expect(normalizeSettings({ general: { sidebarCollapsed: 'yes' } }).general.sidebarCollapsed).toBe(false);
  });

  it('defaults API keys last and keeps only a valid stored order', () => {
    expect(normalizeSettings({}).proxy.apiKeyOrder).toBe('last');
    expect(normalizeSettings({ proxy: { apiKeyOrder: 'first' } }).proxy.apiKeyOrder).toBe('first');
    expect(normalizeSettings({ proxy: { apiKeyOrder: 'middle' } }).proxy.apiKeyOrder).toBe('last');
    expect(normalizeSettings({}).proxy.serverErrors).toBe('stay');
    expect(normalizeSettings({ proxy: { serverErrors: 'switch' } }).proxy.serverErrors).toBe('switch');
    expect(normalizeSettings({ proxy: { serverErrors: 'panic' } }).proxy.serverErrors).toBe('stay');
  });

  it('defaults update auto-check on and keeps a stored choice', () => {
    expect(normalizeSettings({}).updates.autoCheck).toBe(true);
    expect(normalizeSettings({ updates: { autoCheck: false } }).updates.autoCheck).toBe(false);
  });

  it('defaults the update channel to stable and drops unknown ones', () => {
    expect(normalizeSettings({}).updates.channel).toBe('stable');
    expect(normalizeSettings({ updates: { channel: 'nightly' } }).updates.channel).toBe('nightly');
    expect(normalizeSettings({ updates: { channel: 'beta' } }).updates.channel).toBe('stable');
  });

  it('defaults and normalizes automatic install settings', () => {
    expect(normalizeSettings({}).updates).toMatchObject({ autoInstall: 'off', installMinute: DEFAULT_UPDATE_INSTALL_MINUTE });
    for (const autoInstall of UPDATE_INSTALL_MODES) {
      expect(normalizeSettings({ updates: { autoInstall } }).updates.autoInstall).toBe(autoInstall);
    }
    expect(normalizeSettings({ updates: { autoInstall: 'invalid', installMinute: '03:00' } }).updates).toMatchObject({ autoInstall: 'off', installMinute: DEFAULT_UPDATE_INSTALL_MINUTE });
    expect(normalizeSettings({ updates: { installMinute: -1 } }).updates.installMinute).toBe(0);
    expect(normalizeSettings({ updates: { installMinute: 1440 } }).updates.installMinute).toBe(1439);
    expect(normalizeSettings({ updates: { installMinute: 180.6 } }).updates.installMinute).toBe(181);
  });
});

describe('forecastHours', () => {
  it('migrates the old whole-day setting to hours', () => {
    expect(normalizeSettings({ dashboard: { forecastDays: 3 } }).dashboard.forecastHours).toBe(72);
  });

  it('keeps a stored hour length over the old day setting', () => {
    expect(normalizeSettings({ dashboard: { forecastHours: 4, forecastDays: 3 } }).dashboard.forecastHours).toBe(4);
  });
});

describe('proxyConfigChanged', () => {
  const withProxy = (p: Partial<typeof DEFAULT_SETTINGS.proxy>) => ({ ...DEFAULT_SETTINGS, proxy: { ...DEFAULT_SETTINGS.proxy, ...p } });

  it('is true for settings written to config.yaml', () => {
    expect(proxyConfigChanged(DEFAULT_SETTINGS, withProxy({ strategy: 'round-robin' }))).toBe(true);
    expect(proxyConfigChanged(DEFAULT_SETTINGS, withProxy({ firstByteTimeoutSeconds: 30 }))).toBe(true);
    expect(proxyConfigChanged(DEFAULT_SETTINGS, withProxy({ usageLookupSettleSeconds: 30 }))).toBe(true);
    expect(proxyConfigChanged(DEFAULT_SETTINGS, withProxy({ apiKeyOrder: 'first' }))).toBe(true);
    expect(proxyConfigChanged(DEFAULT_SETTINGS, withProxy({ serverErrors: 'switch' }))).toBe(true);
    expect(proxyConfigChanged(DEFAULT_SETTINGS, withProxy({ requestLog: true }))).toBe(true);
    expect(proxyConfigChanged(DEFAULT_SETTINGS, withProxy({ sessionHoldMinutes: 45 }))).toBe(true);
  });

  it('ignores the account override, which goes through the management API', () => {
    expect(proxyConfigChanged(DEFAULT_SETTINGS, withProxy({ preferredAccounts: { claude: 'abc' } }))).toBe(false);
  });
});

it('reads legacy Spillway notice delivery as overlay', () => {
  expect(normalizeSettings({ notifications: { delivery: 'spillway' } }).notifications.delivery).toBe('overlay');
});
