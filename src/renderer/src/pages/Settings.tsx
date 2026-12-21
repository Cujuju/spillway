import SlidersHorizontal from 'lucide-solid/icons/sliders-horizontal';
import Palette from 'lucide-solid/icons/palette';
import Bell from 'lucide-solid/icons/bell';
import Power from 'lucide-solid/icons/power';
import Route from 'lucide-solid/icons/route';
import Timer from 'lucide-solid/icons/timer';
import LayoutDashboard from 'lucide-solid/icons/layout-dashboard';
import HardDrive from 'lucide-solid/icons/hard-drive';
import FileText from 'lucide-solid/icons/file-text';
import Database from 'lucide-solid/icons/database';
import CircleDollarSign from 'lucide-solid/icons/circle-dollar-sign';
import Smartphone from 'lucide-solid/icons/smartphone';
import Download from 'lucide-solid/icons/download';
import Info from 'lucide-solid/icons/info';
import ServerIcon from 'lucide-solid/icons/server';
import { createSignal, Match, Show, Switch } from 'solid-js';
import type { ApiKeyOrder, AppSettings, RoutingStrategy, ServerErrorAction } from '@shared/settings';
import { AboutSection } from '../components/AboutSection';
import { ActivityStorageSettings } from '../components/ActivityStorage';
import { ClickHouseSettings } from '../components/ClickHouseSettings';
import { InstancesSettings } from '../components/InstancesSettings';
import { instancesSupported } from '../lib/instances';
import { RequestCaptureSettings } from '../components/RequestCapture';
import { MobileSettings } from '../components/MobileSettings';
import { NotificationSettings } from '../components/NotificationSettings';
import { SectionedPage, type NavGroup } from '../components/SectionedPage';
import { ThemePicker } from '../components/ThemePicker';
import { TrayIconSettings } from '../components/TrayIconSettings';
import { UpdateSettings } from '../components/UpdateSettings';
import { WindowStartSettings } from '../components/WindowStartSettings';
import { RhythmZipSetting } from '../components/RhythmZipSetting';
import { PlanPriceSettings } from '../components/PlanPriceSettings';
import { OS_NAME, TASKBAR_NAME, TRAY_NAME } from '../lib/platform';
import { NumberField, Seg, Select, SettingRow, SettingsGroup, Toggle } from '../components/ui';
import { setSettingsSection as setSection, settings, settingsSection as section, updateSettings, type SettingsSection } from '../store';

const ICON_PX = 14;

const NAV: NavGroup<SettingsSection>[] = [
  { group: 'App', items: [
    { id: 'general', icon: SlidersHorizontal, label: 'General' },
    { id: 'appearance', icon: Palette, label: 'Appearance' },
    { id: 'notifications', icon: Bell, label: 'Notifications' },
    { id: 'startup', icon: Power, label: 'Startup' },
  ] },
  { group: 'Proxy', items: [
    { id: 'proxy', icon: Route, label: 'Routing & server' },
    { id: 'windowStart', icon: Timer, label: 'Rolling windows' },
    { id: 'dashboard', icon: LayoutDashboard, label: 'Dashboard' },
  ] },
  { group: 'Data', items: [
    { id: 'storage', icon: HardDrive, label: 'Storage' },
    { id: 'capture', icon: FileText, label: 'Request capture' },
    { id: 'clickhouse', icon: Database, label: 'ClickHouse', title: 'ClickHouse export' },
    { id: 'planPrices', icon: CircleDollarSign, label: 'Plan prices' },
  ] },
  { group: 'System', items: [
    { id: 'mobile', icon: Smartphone, label: 'Mobile' },
    ...(instancesSupported() ? [{ id: 'instances' as const, icon: ServerIcon, label: 'Instances' }] : []),
    { id: 'updates', icon: Download, label: 'Updates' },
    { id: 'about', icon: Info, label: 'About', gapBefore: true },
  ] },
];

const STRATEGIES: { value: RoutingStrategy; label: string; help: string }[] = [
  { value: 'soonest-reset', label: 'Soonest reset', help: 'Use the account whose weekly (then 5-hour) limit resets first, spending quota before it expires.' },
  { value: 'fill-first', label: 'Fill first', help: 'Use one account until it is limited, then the next.' },
  { value: 'round-robin', label: 'Round robin', help: 'Rotate accounts on each request.' },
  { value: 'weighted-round-robin', label: 'Weighted round robin', help: 'Rotate, favouring accounts by weight.' },
];

const API_KEY_ORDERS: readonly { value: ApiKeyOrder; label: string; help: string }[] = [
  { value: 'last', label: 'Use last', help: 'Subscriptions first; API keys only while every subscription is limited.' },
  { value: 'first', label: 'Use first', help: 'API keys first; subscriptions only while every API key is limited or off.' },
];

const SERVER_ERROR_ACTIONS: readonly { value: ServerErrorAction; label: string; help: string }[] = [
  { value: 'stay', label: 'Stay', help: 'Overloads, 5xx errors and dropped connections return to the client, which retries on the same account and keeps its prompt cache.' },
  { value: 'switch', label: 'Switch account', help: 'Retry on another account; the prompt cache starts over and the failed account rests for a minute.' },
];

type ClientDrift = AppSettings['proxy']['clientDrift'];
const CLIENT_DRIFT_ACTIONS: readonly { value: ClientDrift; label: string; help: string }[] = [
  { value: 'warn', label: 'Warn', help: 'Notify when something removes or overrides client settings applied on the Proxy page.' },
  { value: 'reapply', label: 'Re-apply', help: 'Put back client settings that something removes or overrides. Claude Code’s managed settings need administrator approval, so they only warn.' },
];

type Draft = AppSettings;
const set = (fn: (d: Draft) => void) => void updateSettings(fn);

function Startup() {
  const g = () => settings().general;
  return (
    <SettingsGroup title="When you sign in">
      <SettingRow label="Launch at login" help={`Open when you sign in to ${OS_NAME}. Installed builds only.`}>
        <Toggle value={g().launchAtLogin} onChange={(v) => set((d) => void (d.general.launchAtLogin = v))} />
      </SettingRow>
      <SettingRow label="Start minimized" help={`At login, open to the ${TRAY_NAME} without the window.`}>
        <Toggle value={g().startMinimized} onChange={(v) => set((d) => void (d.general.startMinimized = v))} />
      </SettingRow>
      <p class="card card-wash startup-outcome">
        {g().launchAtLogin ? `Spillway will open at login${g().startMinimized ? ' in the ' + TRAY_NAME : ' with the window visible'}.`
          : 'Spillway won’t open automatically at login. Start minimized only affects login launches.'}
      </p>
    </SettingsGroup>
  );
}

function General() {
  const g = () => settings().general;
  return (
    <>
      <SettingsGroup title="Window">
        <SettingRow label={`Close to ${TRAY_NAME}`} help={`Closing hides the window and the proxy keeps running. Quit from the ${TRAY_NAME} menu.`}>
          <Toggle value={g().closeToTray} onChange={(v) => set((d) => void (d.general.closeToTray = v))} />
        </SettingRow>
        <SettingRow label={`Minimize to ${TRAY_NAME}`} help={`Minimizing hides the window from the ${TASKBAR_NAME}.`}>
          <Toggle value={g().minimizeToTray} onChange={(v) => set((d) => void (d.general.minimizeToTray = v))} />
        </SettingRow>
        <SettingRow label="Confirm before quitting" help="Quitting stops the proxy and any session using it.">
          <Toggle value={g().confirmQuit} onChange={(v) => set((d) => void (d.general.confirmQuit = v))} />
        </SettingRow>
      </SettingsGroup>
      <TrayIconSettings />
    </>
  );
}

function Appearance() {
  return (
    <SettingsGroup>
      <SettingRow stacked label="Theme" help={`System follows ${OS_NAME}'s light or dark mode.`}>
        <ThemePicker value={settings().general.theme} onChange={(v) => set((d) => void (d.general.theme = v))} />
      </SettingRow>
    </SettingsGroup>
  );
}

function ProxySection() {
  const p = () => settings().proxy;
  return (
    <>
      <SettingsGroup title="Startup">
        <SettingRow label="Start proxy with the app">
          <Toggle value={p().autoStart} onChange={(v) => set((d) => void (d.proxy.autoStart = v))} />
        </SettingRow>
        <SettingRow label="Restart on crash" help="Backs off between attempts and gives up after repeated crashes.">
          <Toggle value={p().restartOnCrash} onChange={(v) => set((d) => void (d.proxy.restartOnCrash = v))} />
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title="Routing">
        <SettingRow label="Routing strategy" help={STRATEGIES.find((s) => s.value === p().strategy)?.help}>
          <Select label="Routing strategy" value={p().strategy} options={STRATEGIES} onChange={(v) => set((d) => void (d.proxy.strategy = v))} />
        </SettingRow>
        <SettingRow label="API keys" help={API_KEY_ORDERS.find((o) => o.value === p().apiKeyOrder)?.help}>
          <Seg value={p().apiKeyOrder} options={API_KEY_ORDERS} onChange={(v) => set((d) => void (d.proxy.apiKeyOrder = v))} />
        </SettingRow>
        <SettingRow label="Session affinity" help="Keep each conversation on its first account, so its prompt cache stays warm.">
          <Toggle value={p().sessionAffinity} onChange={(v) => set((d) => void (d.proxy.sessionAffinity = v))} />
        </SettingRow>
        <Show when={p().sessionAffinity}>
          <SettingRow nested label="Affinity lifetime" help="An idle conversation is re-routed after this long.">
            <NumberField value={p().sessionAffinityTtlMinutes} unit="min" onCommit={(v) => set((d) => void (d.proxy.sessionAffinityTtlMinutes = v))} />
          </SettingRow>
          <SettingRow nested label="Wait for a near reset" help="When a conversation's account runs out but resets within this long, wait (T3 Code snoozes) instead of moving and re-sending its whole context. Only if its prompt cache lasts until the reset (1 hour in Claude Code). 0 turns it off.">
            <NumberField value={p().sessionHoldMinutes} unit="min" onCommit={(v) => set((d) => void (d.proxy.sessionHoldMinutes = v))} />
          </SettingRow>
        </Show>
        <SettingRow label="On server errors" help={SERVER_ERROR_ACTIONS.find((o) => o.value === p().serverErrors)?.help}>
          <Seg value={p().serverErrors} options={SERVER_ERROR_ACTIONS} onChange={(v) => set((d) => void (d.proxy.serverErrors = v))} />
        </SettingRow>
        <SettingRow label="First-byte timeout" help="Cancel a stream silent for this long and treat it as a server error. 0 turns it off.">
          <NumberField value={p().firstByteTimeoutSeconds} unit="s" onCommit={(v) => set((d) => void (d.proxy.firstByteTimeoutSeconds = v))} />
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title="Server">
        <SettingRow label="Port" help="Restarts the proxy; re-apply clients on the Proxy page afterwards.">
          <NumberField value={p().port} onCommit={(v) => set((d) => void (d.proxy.port = v))} />
        </SettingRow>
        <SettingRow label="Allow LAN connections" help="Listen on all interfaces; other devices still need the client key. Restarts the proxy.">
          <Toggle value={p().allowLan} onChange={(v) => set((d) => void (d.proxy.allowLan = v))} />
        </SettingRow>
        <SettingRow stacked label="Proxy executable" help="Empty uses the bundled cli-proxy-api. A custom build must support MANAGEMENT_SUPERVISOR_PASSWORD, or the app cannot manage it.">
          <input class="input wide tabular" readOnly value={p().executablePath} placeholder="Bundled" />
          <button class="btn" onClick={() => void window.api.pickProxyExecutable().then((path) => path && set((d) => void (d.proxy.executablePath = path)))}>Browse…</button>
          <Show when={p().executablePath}>
            <button class="btn ghost" onClick={() => set((d) => void (d.proxy.executablePath = ''))}>Use bundled</button>
          </Show>
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title="Clients">
        <SettingRow label="When client settings change" help={CLIENT_DRIFT_ACTIONS.find((o) => o.value === p().clientDrift)?.help}>
          <Seg value={p().clientDrift} options={CLIENT_DRIFT_ACTIONS} onChange={(v) => set((d) => void (d.proxy.clientDrift = v))} />
        </SettingRow>
      </SettingsGroup>
    </>
  );
}

function DashboardSection() {
  const db = () => settings().dashboard;
  return (
    <SettingsGroup>
      <RhythmZipSetting />
      <SettingRow label="Refresh interval" help="How often the app reads limits from the proxy, which looks up live usage on its own schedule.">
        <NumberField value={db().refreshIntervalSeconds} unit="s" onCommit={(v) => set((d) => void (d.dashboard.refreshIntervalSeconds = v))} />
      </SettingRow>
      <SettingRow label="Live usage lookup interval" help="When a Claude account has new traffic, look up usage this many seconds after its previous lookup, even during steady use. 0 turns this off (lookups every 15 minutes and on Refresh).">
        <NumberField value={settings().proxy.usageLookupSettleSeconds} unit="s" onCommit={(v) => set((d) => void (d.proxy.usageLookupSettleSeconds = v))} />
      </SettingRow>
      <SettingRow label="Show emails" help="Off masks account emails, for screenshots and streams.">
        <Toggle value={db().showEmails} onChange={(v) => set((d) => void (d.dashboard.showEmails = v))} />
      </SettingRow>
      <SettingRow label="Forecast length" help="How far ahead the chart projects usage. The chart's Next menu sets it too.">
        <span class="forecast-sample" aria-hidden="true" />
        <NumberField value={db().forecastHours} unit="h" onCommit={(v) => set((d) => void (d.dashboard.forecastHours = v))} />
      </SettingRow>
      <SettingRow label="Drain-rate lookback" help="History behind the %/hour rate and the chart's default range.">
        <NumberField value={db().drainLookbackHours} unit="h" onCommit={(v) => set((d) => void (d.dashboard.drainLookbackHours = v))} />
      </SettingRow>
      <SettingRow label="Sort accounts by">
        <Seg value={db().accountSort} options={[{ value: 'reset', label: 'Soonest reset' }, { value: 'usage', label: 'Most left' }, { value: 'name', label: 'Name' }] as const} onChange={(v) => set((d) => void (d.dashboard.accountSort = v))} />
      </SettingRow>
    </SettingsGroup>
  );
}

export function Settings() {
  return (
    <SectionedPage nav={NAV} section={section()} onSelect={setSection}>
      <Switch>
        <Match when={section() === 'general'}><General /></Match>
        <Match when={section() === 'mobile'}><MobileSettings /></Match>
        <Match when={section() === 'appearance'}><Appearance /></Match>
        <Match when={section() === 'startup'}><Startup /></Match>
        <Match when={section() === 'proxy'}><ProxySection /></Match>
        <Match when={section() === 'windowStart'}><WindowStartSettings /></Match>
        <Match when={section() === 'dashboard'}><DashboardSection /></Match>
        <Match when={section() === 'notifications'}><NotificationSettings /></Match>
        <Match when={section() === 'updates'}><UpdateSettings /></Match>
        <Match when={section() === 'capture'}><RequestCaptureSettings /></Match>
        <Match when={section() === 'storage'}><ActivityStorageSettings /></Match>
        <Match when={section() === 'clickhouse'}><ClickHouseSettings /></Match>
        <Match when={section() === 'planPrices'}><PlanPriceSettings /></Match>
        <Match when={section() === 'instances' && instancesSupported()}><InstancesSettings /></Match>
        <Match when={section() === 'about'}><AboutSection /></Match>
      </Switch>
    </SectionedPage>
  );
}
