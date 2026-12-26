import { HoverTip } from './ChartTip';
import { compacting, compactionLabel, COMPACTION_NOTE, importLabel, migrating, migrationLabel, MIGRATION_NOTE } from './ActivityImport';
import ActivityIcon from 'lucide-solid/icons/activity';
import ChevronLeft from 'lucide-solid/icons/chevron-left';
import ChevronRight from 'lucide-solid/icons/chevron-right';
import CircleHelp from 'lucide-solid/icons/circle-question-mark';
import Gauge from 'lucide-solid/icons/gauge';
import Network from 'lucide-solid/icons/network';
import ScrollText from 'lucide-solid/icons/scroll-text';
import SettingsIcon from 'lucide-solid/icons/settings';
import { createSelector, For, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { activityCompaction, activityImport, archiveMigration, page, setPage, settings, snapshot, updateSettings, type Page } from '../store';
import { isMac } from '../lib/platform';
import { BuildCard } from './BuildCard';
import { InstanceSwitcher } from './InstanceSwitcher';
import { ProxyStateIcon, proxyStatusText } from './ProxyState';
import { appLocale } from '@shared/timeFormat';
import { byteSize } from '../lib/format';

const ICON_PX = 15;
const TOGGLE_ICON_PX = 12;
/** Same key as VS Code's sidebar toggle. */
const TOGGLE_KEY = 'b';
const TOGGLE_SHORTCUT = isMac ? '⌘B' : 'Ctrl+B';

interface NavItem {
  id: Page;
  label: string;
  icon: () => JSX.Element;
  /** Draws a rule above the item, setting it apart from the views before it. */
  dividerBefore?: boolean;
}

const NAV: { group: string; items: NavItem[] }[] = [
  {
    group: 'Monitor',
    items: [
      { id: 'dashboard', label: 'Dashboard', icon: () => <Gauge size={ICON_PX} /> },
      { id: 'activity', label: 'Activity', icon: () => <ActivityIcon size={ICON_PX} /> },
      { id: 'providers', label: 'Providers', icon: () => <Network size={ICON_PX} />, dividerBefore: true },
    ],
  },
  {
    group: 'System',
    items: [
      { id: 'proxy', label: 'Proxy', icon: () => <ProxyStateIcon size={ICON_PX} /> },
      { id: 'logs', label: 'Logs', icon: () => <ScrollText size={ICON_PX} /> },
      { id: 'settings', label: 'Settings', icon: () => <SettingsIcon size={ICON_PX} /> },
      { id: 'help', label: 'Help', icon: () => <CircleHelp size={ICON_PX} />, dividerBefore: true },
    ],
  },
];

/** Page navigation. Collapsed, it is an icon rail: labels move to tooltips and badges sit on the icons. Toggles by button, shortcut, or double-clicking an item. */
export function Sidebar(props: { preload: (target: Page) => void }) {
  const selected = createSelector(page);
  const accountCount = () => snapshot()?.credentials.length ?? 0;
  const collapsed = () => settings().general.sidebarCollapsed;
  const toggle = () => void updateSettings((d) => { d.general.sidebarCollapsed = !d.general.sidebarCollapsed; });
  const onKey = (e: KeyboardEvent) => {
    const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    if (!mod || e.shiftKey || e.altKey || e.repeat || e.key.toLowerCase() !== TOGGLE_KEY) return;
    e.preventDefault();
    toggle();
  };
  onMount(() => window.addEventListener('keydown', onKey));
  onCleanup(() => window.removeEventListener('keydown', onKey));
  const toggleLabel = () => `${collapsed() ? 'Expand' : 'Collapse'} sidebar (${TOGGLE_SHORTCUT})`;
  const rows = (item: NavItem) => item.id === 'proxy'
    ? [{ label: 'Status', value: proxyStatusText() }]
    : item.id === 'activity' && compacting()
      ? [
        { label: 'Copied', value: byteSize(activityCompaction().done) },
        { label: 'Live data', value: byteSize(activityCompaction().total) },
      ]
    : item.id === 'activity' && migrating()
      ? [
        { label: 'Upgraded requests', value: archiveMigration().done.toLocaleString(appLocale()) },
        { label: 'Total requests', value: archiveMigration().total.toLocaleString(appLocale()) },
      ]
    : item.id === 'activity' && activityImport().state === 'importing'
      ? [
        { label: 'Completed files', value: activityImport().filesDone.toLocaleString(appLocale()) },
        { label: 'Total files', value: activityImport().filesTotal.toLocaleString(appLocale()) },
      ] : [];
  return (
    <nav class="sidebar" classList={{ collapsed: collapsed() }}>
      <InstanceSwitcher collapsed={collapsed()} />
      <For each={NAV}>
        {(group, i) => (
          <>
            {/* Groups are ruled apart in both modes; collapsed drops only the heading text. */}
            <Show when={i() > 0}>
              <div class="sidebar-divider" role="separator" />
            </Show>
            <Show when={!collapsed()}>
              <div class="sidebar-group">{group.group}</div>
            </Show>
            <For each={group.items}>
              {(item) => {
                const button = () => (
                <button
                  class="nav-btn"
                  classList={{ active: selected(item.id) }}
                  title={rows(item).length ? undefined : collapsed() ? item.label : undefined}
                  aria-label={item.label}
                  onPointerEnter={() => props.preload(item.id)}
                  onFocus={() => props.preload(item.id)}
                  onClick={() => setPage(item.id)}
                  onDblClick={toggle}
                >
                  {item.icon()}
                  <Show when={item.id === 'activity' && (compacting() || migrating() || activityImport().state === 'importing')}><span class="badge" aria-label={compacting() ? compactionLabel() : migrating() ? migrationLabel() : importLabel()}>•</span></Show>
                  <Show when={!collapsed()}>
                    <span class="spacer">{item.label}</span>
                  </Show>
                  {/* Collapsed, CSS pins the badge to the icon's corner. */}
                  <Show when={item.id === 'providers' && accountCount() > 0}>
                    <span class="badge">{accountCount()}</span>
                  </Show>
                </button>
                );
                return <>

                <Show when={item.dividerBefore}>
                  <div class="sidebar-divider" role="separator" />
                </Show>
                <Show when={rows(item).length} fallback={button()}>
                  <HoverTip title={item.id === 'activity' && compacting() ? 'Compacting activity data' : item.id === 'activity' && migrating() ? 'Upgrading recorded bodies' : item.label} rows={rows(item)} note={item.id === 'activity' && compacting() ? COMPACTION_NOTE : item.id === 'activity' && migrating() ? MIGRATION_NOTE : undefined} layout="contents">{button()}</HoverTip>
                </Show>
                </>;
              }}
            </For>
          </>
        )}
      </For>
      <Show when={!collapsed()}>
        <BuildCard />
      </Show>
      <button
        type="button"
        class="sidebar-toggle"
        title={toggleLabel()}
        aria-label={toggleLabel()}
        aria-expanded={!collapsed()}
        onClick={toggle}
      >
        {collapsed() ? <ChevronRight size={TOGGLE_ICON_PX} /> : <ChevronLeft size={TOGGLE_ICON_PX} />}
      </button>
    </nav>
  );
}
