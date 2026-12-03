import { createEffect, createMemo, For, onCleanup, Show } from 'solid-js';
import { createReorderList } from '@cujuju/solid-reorder-list';
import type { MobileAccount, MobileSnapshot } from '@shared/mobileCompanion';
import {
  accountOrderKey,
  orderAccounts,
  orderProviders,
  type MobileDisplayOrder,
  type QuotaActivityStyle,
} from '@shared/mobileQuotaActivity';
import { providerLabel } from '@shared/trayValues';
import { ProviderGlyph } from '@/components/ui';
import { ChevronLeft, ChevronRight, Gauge, GripVertical } from '@/lib/icons';
import { dashboardProviders } from '@/lib/poolWindows';
import { desktop } from './desktop';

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
  const multiAccountGroups = createMemo(() => groups().filter((group) => group.accounts.length > 1));
  const poolStyle = () => props.order.poolStyle ?? 'bands';
  const accountStyle = () => props.order.accountStyle ?? 'bands';

  const moveProvider = (from: number, to: number) => {
    const next = moved(providers(), from, to);
    if (next) props.onChange({ ...props.order, providers: next });
  };

  const providerReorder = createReorderList({
    ids: providers,
    axis: 'y',
    touchHoldMs: TOUCH_HOLD_MS,
    onReorder: moveProvider,
  });
  useTouchDragScrollLock(() => providerReorder.armedId() !== null || providerReorder.isDragging());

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

        <section class="settings-group" aria-labelledby="order-providers">
          <div class="section-head">
            <h2 id="order-providers" class="section-label">Providers</h2>
          </div>
          <div class="card settings-rows reorder-card">
            <ol class="reorder-list">
              <For each={groups()} fallback={<li class="order-empty secondary">No active providers yet.</li>}>{(group) => (
                <li {...(groups().length > 1 ? providerReorder.itemProps(group.id) : {})} class="reorder-row provider-order-row">
                  <Show when={groups().length > 1}>
                    <span
                      class="reorder-grip"
                      tabindex="0"
                      aria-label={`Reorder ${providerLabel(group.id)}`}
                      onKeyDown={(e) => {
                        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                        e.preventDefault();
                        const from = providers().indexOf(group.id);
                        moveProvider(from, from + (e.key === 'ArrowUp' ? -1 : 1));
                      }}
                    ><GripVertical size={GRIP_SIZE} /></span>
                  </Show>
                  <span class="provider-order-glyph" aria-hidden="true"><ProviderGlyph provider={group.id} size="lg" /></span>
                  <strong class="reorder-title">{providerLabel(group.id)}</strong>
                  <span class="secondary reorder-count">{group.accounts.length} {group.accounts.length === 1 ? 'account' : 'accounts'}</span>
                </li>
              )}</For>
            </ol>
          </div>
          <p class="secondary settings-footnote">Hold any row to drag and reorder. Applies to Quota pools, accounts, and Live Activity.</p>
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
