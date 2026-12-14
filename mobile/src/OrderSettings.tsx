import { createEffect, createMemo, For, onCleanup, Show } from 'solid-js';
import { createReorderList } from '@cujuju/solid-reorder-list';
import type { MobileAccount, MobileSnapshot } from '@shared/mobileCompanion';
import {
  accountOrderKey,
  DASHBOARD_FIVE_HOUR_GRAPH_SECTION,
  DASHBOARD_POOLS_SECTION,
  DASHBOARD_WEEKLY_GRAPH_SECTION,
  defaultDashboardSections,
  orderAccounts,
  orderDashboardSections,
  orderProviders,
  providersFromSections,
  sectionProviderId,
  type MobileDisplayOrder,
  type QuotaActivityStyle,
} from '@shared/mobileQuotaActivity';
import { providerLabel } from '@shared/trayValues';
import { ProviderGlyph } from '@/components/ui';
import ChartLine from 'lucide-solid/icons/chart-line';
import ChevronLeft from 'lucide-solid/icons/chevron-left';
import ChevronRight from 'lucide-solid/icons/chevron-right';
import Gauge from 'lucide-solid/icons/gauge';
import GripVertical from 'lucide-solid/icons/grip-vertical';
import { dashboardProviders } from '@/lib/poolWindows';
import { desktop } from './desktop';
import { durationLineId, FIVE_HOUR_MS, WEEK_MS } from './quotaGraphData';

const ICON_SIZE = 18;
const GRIP_SIZE = 18;
const TOUCH_HOLD_MS = 200;

let scrollLockCount = 0;
function acquireScrollLock(): void {
  if (++scrollLockCount === 1) void desktop.scrollLock(true);
}
function releaseScrollLock(): void {
  scrollLockCount = Math.max(0, scrollLockCount - 1);
  if (scrollLockCount === 0) {
    queueMicrotask(() => {
      if (scrollLockCount === 0) void desktop.scrollLock(false);
    });
  }
}

/** Locks native page scrolling while a press-and-hold reorder is armed or dragging. */
function useTouchDragScrollLock(active: () => boolean): void {
  let held = false;
  createEffect(() => {
    const next = active();
    if (next === held) return;
    held = next;
    if (next) acquireScrollLock();
    else releaseScrollLock();
  });
  const blockTouchScroll = (event: TouchEvent) => {
    if (held && event.cancelable) event.preventDefault();
  };
  window.addEventListener('touchmove', blockTouchScroll, { passive: false });
  onCleanup(() => {
    window.removeEventListener('touchmove', blockTouchScroll);
    if (held) {
      held = false;
      releaseScrollLock();
    }
  });
}

function moved<T>(items: readonly T[], from: number, to: number): T[] | null {
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return null;
  const next = [...items];
  const [item] = next.splice(from, 1);
  if (item === undefined) return null;
  next.splice(to, 0, item);
  return next;
}

function styleSummary(order: MobileDisplayOrder): string {
  const pool = order.poolStyle ?? 'bands';
  const account = order.accountStyle ?? 'bands';
  if (pool === account) return pool === 'bands' ? 'Bands' : 'Bars';
  return 'Mixed';
}

export function DashboardSettingsEntry(props: { order: MobileDisplayOrder; onOpen: () => void }) {
  return (
    <button type="button" class="settings-row" onClick={props.onOpen}>
      <span class="settings-icon" aria-hidden="true"><Gauge size={ICON_SIZE} /></span>
      <span class="settings-row-label">Dashboard</span>
      <span class="settings-row-value">{styleSummary(props.order)}</span>
      <ChevronRight size={16} class="settings-chevron" />
    </button>
  );
}

function StyleToggleRow(props: {
  label: string;
  value: QuotaActivityStyle;
  onChange: (next: QuotaActivityStyle) => void;
}) {
  return (
    <div class="settings-control-row">
      <span class="settings-row-label">{props.label}</span>
      <div class="live-style-switch" role="group" aria-label={`${props.label} style`}>
        <button type="button" aria-pressed={props.value === 'bars'} onClick={() => props.onChange('bars')}>Bars</button>
        <button type="button" aria-pressed={props.value === 'bands'} onClick={() => props.onChange('bands')}>Bands</button>
      </div>
    </div>
  );
}

function AccountOrderGroup(props: {
  provider: string;
  accounts: readonly MobileAccount[];
  onReorder: (keys: string[]) => void;
}) {
  const keys = createMemo(() => props.accounts.map(accountOrderKey));
  const move = (from: number, to: number) => {
    const next = moved(keys(), from, to);
    if (next) props.onReorder(next);
  };
  const reorder = createReorderList({
    ids: keys,
    axis: 'y',
    touchHoldMs: TOUCH_HOLD_MS,
    onReorder: move,
  });
  useTouchDragScrollLock(() => reorder.armedId() !== null || reorder.isDragging());

  return (
    <section class="settings-group" aria-labelledby={`order-accounts-${props.provider}`}>
      <div class="section-head">
        <h2 id={`order-accounts-${props.provider}`} class="section-label order-section-title">
          <span class="order-section-glyph" aria-hidden="true"><ProviderGlyph provider={props.provider} size="sm" /></span>
          {providerLabel(props.provider)} accounts
        </h2>
      </div>
      <div class="card settings-rows reorder-card">
        <ol class="reorder-list">
          <For each={props.accounts}>{(account) => {
            const key = accountOrderKey(account);
            return (
              <li {...reorder.itemProps(key)} class="reorder-row">
                <span
                  class="reorder-grip"
                  tabindex="0"
                  aria-label={`Reorder ${account.label}`}
                  onKeyDown={(e) => {
                    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                    e.preventDefault();
                    const from = keys().indexOf(key);
                    move(from, from + (e.key === 'ArrowUp' ? -1 : 1));
                  }}
                ><GripVertical size={GRIP_SIZE} /></span>
                <strong class="reorder-title">{account.label}</strong>
                <Show when={account.plan}><span class="plan">{account.plan}</span></Show>
              </li>
            );
          }}</For>
        </ol>
      </div>
    </section>
  );
}

/** Moves one item inside a saved order relative to its visible neighbor so absent items never shift. */
function moveWithinSavedOrder(saved: readonly string[], visible: readonly string[], from: number, to: number): string[] {
  const item = visible[from];
  if (!item) return [...saved];
  const nextVisible = moved(visible, from, to);
  if (!nextVisible) return [...saved];
  const base = [...new Set([...saved, ...visible])].filter((id) => id !== item);
  const after = nextVisible[to + 1];
  const before = nextVisible[to - 1];
  const insertAt = to > from
    ? (before !== undefined ? base.indexOf(before) + 1 : 0)
    : (after !== undefined ? base.indexOf(after) : base.length);
  base.splice(insertAt < 0 ? base.length : insertAt, 0, item);
  return base;
}

export function DashboardSettingsScreen(props: {
  snapshot: MobileSnapshot;
  order: MobileDisplayOrder;
  onChange: (next: MobileDisplayOrder) => void;
  onBack: () => void;
}) {
  const defaultProviders = createMemo(() => dashboardProviders(props.snapshot.accounts).map(({ id }) => id));
  const providers = createMemo(() => orderProviders(defaultProviders(), props.order.providers));
  const groups = createMemo(() => providers().map((id) => ({
    id,
    accounts: orderAccounts(props.snapshot.accounts.filter((account) => account.provider === id), props.order.accounts[id]),
  })));
  const accountCounts = createMemo(() => new Map(groups().map((g) => [g.id, g.accounts.length])));
  const multiAccountGroups = createMemo(() => groups().filter((group) => group.accounts.length > 1));
  const poolStyle = () => props.order.poolStyle ?? 'bands';
  const accountStyle = () => props.order.accountStyle ?? 'bands';

  const hasPools = createMemo(() => (props.snapshot.providerQuotaPools?.length ?? 0) > 0);
  const hasWeekly = createMemo(() => durationLineId(props.snapshot.quotaGraphs, WEEK_MS) !== null);
  const hasFiveHour = createMemo(() => durationLineId(props.snapshot.quotaGraphs, FIVE_HOUR_MS) !== null);
  const availableSections = createMemo(() => {
    const base = defaultDashboardSections(providers(), hasWeekly(), hasFiveHour());
    return hasPools() ? base : base.filter((id) => id !== DASHBOARD_POOLS_SECTION);
  });
  const sections = createMemo(() => orderDashboardSections(availableSections(), props.order.sections));

  const moveSection = (from: number, to: number) => {
    const visible = sections();
    if (!moved(visible, from, to)) return;
    const baseProviders = orderProviders([...props.order.providers, ...providers()], props.order.providers);
    const savedSections = props.order.sections?.length
      ? props.order.sections
      : defaultDashboardSections(baseProviders, hasWeekly(), hasFiveHour());
    const nextSections = moveWithinSavedOrder(savedSections, visible, from, to);
    const nextProviders = providersFromSections(nextSections);
    props.onChange({
      ...props.order,
      sections: nextSections,
      providers: nextProviders,
    });
  };

  const sectionReorder = createReorderList({
    ids: sections,
    axis: 'y',
    touchHoldMs: TOUCH_HOLD_MS,
    onReorder: moveSection,
  });
  useTouchDragScrollLock(() => sectionReorder.armedId() !== null || sectionReorder.isDragging());

  const sectionLabel = (id: string): string => {
    if (id === DASHBOARD_POOLS_SECTION) return 'Quota pools';
    if (id === DASHBOARD_WEEKLY_GRAPH_SECTION) return 'Weekly quota graph';
    if (id === DASHBOARD_FIVE_HOUR_GRAPH_SECTION) return '5-hour quota graph';
    const pid = sectionProviderId(id);
    return pid ? providerLabel(pid) : id;
  };

  return (
    <>
      <header class="live-nav">
        <button type="button" onClick={props.onBack}><ChevronLeft size={18} />Settings</button>
        <h1>Dashboard</h1>
      </header>
      <div class="settings-index">
        <section class="settings-group" aria-labelledby="dashboard-style">
          <h2 id="dashboard-style" class="section-label">Style</h2>
          <div class="card settings-rows">
            <StyleToggleRow label="Quota pools" value={poolStyle()} onChange={(next) => props.onChange({ ...props.order, poolStyle: next })} />
            <StyleToggleRow label="Accounts" value={accountStyle()} onChange={(next) => props.onChange({ ...props.order, accountStyle: next })} />
          </div>
        </section>

        <section class="settings-group" aria-labelledby="order-sections">
          <div class="section-head">
            <h2 id="order-sections" class="section-label">Dashboard sections</h2>
          </div>
          <div class="card settings-rows reorder-card">
            <ol class="reorder-list">
              <For each={sections()} fallback={<li class="order-empty secondary">No active sections yet.</li>}>{(sectionId) => {
                const pid = () => sectionProviderId(sectionId);
                const count = () => {
                  const id = pid();
                  return id ? (accountCounts().get(id) ?? 0) : null;
                };
                return (
                  <li {...(sections().length > 1 ? sectionReorder.itemProps(sectionId) : {})} class="reorder-row provider-order-row">
                    <Show when={sections().length > 1}>
                      <span
                        class="reorder-grip"
                        tabindex="0"
                        aria-label={`Reorder ${sectionLabel(sectionId)}`}
                        onKeyDown={(e) => {
                          if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                          e.preventDefault();
                          const from = sections().indexOf(sectionId);
                          moveSection(from, from + (e.key === 'ArrowUp' ? -1 : 1));
                        }}
                      ><GripVertical size={GRIP_SIZE} /></span>
                    </Show>
                    <Show
                      when={pid()}
                      fallback={
                        <span class="settings-icon section-order-icon" aria-hidden="true">
                          <Show when={sectionId === DASHBOARD_POOLS_SECTION} fallback={<ChartLine size={16} />}>
                            <Gauge size={16} />
                          </Show>
                        </span>
                      }
                    >
                      {(id) => <span class="provider-order-glyph" aria-hidden="true"><ProviderGlyph provider={id()} size="lg" /></span>}
                    </Show>
                    <strong class="reorder-title">{sectionLabel(sectionId)}</strong>
                    <Show when={count() !== null}>
                      <span class="secondary reorder-count">{count()} {count() === 1 ? 'account' : 'accounts'}</span>
                    </Show>
                  </li>
                );
              }}</For>
            </ol>
          </div>
          <p class="secondary settings-footnote">Hold any row to drag and reorder sections on the Dashboard. Provider order also applies to Quota pools, Graphs, and Live Activity.</p>
        </section>

        <For each={multiAccountGroups()}>{(group) => (
          <AccountOrderGroup
            provider={group.id}
            accounts={group.accounts}
            onReorder={(keys) => props.onChange({
              ...props.order,
              accounts: { ...props.order.accounts, [group.id]: keys },
            })}
          />
        )}</For>
      </div>
    </>
  );
}
