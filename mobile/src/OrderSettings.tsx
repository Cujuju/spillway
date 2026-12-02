import { createMemo, For, Show } from 'solid-js';
import type { MobileSnapshot } from '@shared/mobileCompanion';
import {
  accountOrderKey,
  EMPTY_DISPLAY_ORDER,
  orderAccounts,
  orderProviders,
  type MobileDisplayOrder,
} from '@shared/mobileQuotaActivity';
import { providerLabel } from '@shared/trayValues';
import { ProviderGlyph } from '@/components/ui';
import { ArrowLeftRight, ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from '@/lib/icons';
import { dashboardProviders } from '@/lib/poolWindows';

const ICON_SIZE = 18;
const MOVE_ICON_SIZE = 20;

export function hasCustomOrder(order: MobileDisplayOrder): boolean {
  return order.providers.length > 0 || Object.values(order.accounts).some((ids) => ids.length > 0);
}

export function OrderEntry(props: { order: MobileDisplayOrder; onOpen: () => void }) {
  return (
    <button type="button" class="settings-row" onClick={props.onOpen}>
      <span class="settings-icon" aria-hidden="true"><ArrowLeftRight size={ICON_SIZE} /></span>
      <span class="settings-row-label">Order</span>
      <span class="settings-row-value">{hasCustomOrder(props.order) ? 'Custom' : 'Default'}</span>
      <ChevronRight size={16} class="settings-chevron" />
    </button>
  );
}

export function OrderScreen(props: {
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

  function moveProvider(index: number, offset: number): void {
    const ids = [...providers()];
    const [moved] = ids.splice(index, 1);
    if (!moved) return;
    ids.splice(index + offset, 0, moved);
    props.onChange({ ...props.order, providers: ids });
  }

  function moveAccount(provider: string, index: number, offset: number): void {
    const group = groups().find((entry) => entry.id === provider);
    if (!group) return;
    const keys = group.accounts.map(accountOrderKey);
    const [moved] = keys.splice(index, 1);
    if (!moved) return;
    keys.splice(index + offset, 0, moved);
    props.onChange({
      ...props.order,
      accounts: { ...props.order.accounts, [provider]: keys },
    });
  }

  return (
    <>
      <header class="live-nav">
        <button type="button" onClick={props.onBack}><ChevronLeft size={15} />Settings</button>
        <h1>Order</h1>
      </header>
      <div class="settings-index">
        <section class="settings-group" aria-labelledby="order-providers">
          <div class="section-head">
            <h2 id="order-providers" class="section-label">Providers</h2>
            <Show when={hasCustomOrder(props.order)}>
              <button type="button" class="section-text-action" onClick={() => props.onChange(EMPTY_DISPLAY_ORDER)}>Reset</button>
            </Show>
          </div>
          <div class="card settings-rows">
            <ol class="desktops">
              <For each={groups()} fallback={<li class="order-empty secondary">No active providers yet.</li>}>{(group, index) => (
                <li class="desktop order-row">
                  <div class="desktop-info">
                    <span class="desktop-rank" aria-hidden="true">{index() + 1}</span>
                    <span class="order-glyph" aria-hidden="true"><ProviderGlyph provider={group.id} size="sm" /></span>
                    <div class="desktop-text">
                      <strong>{providerLabel(group.id)}</strong>
                      <span class="secondary">{group.accounts.length} {group.accounts.length === 1 ? 'account' : 'accounts'}</span>
                    </div>
                  </div>
                  <Show when={groups().length > 1}>
                    <div class="desktop-actions">
                      <button type="button" class="icon-button" aria-label={`Move ${providerLabel(group.id)} up`}
                        disabled={index() === 0} onClick={() => moveProvider(index(), -1)}><ChevronUp size={MOVE_ICON_SIZE} /></button>
                      <button type="button" class="icon-button" aria-label={`Move ${providerLabel(group.id)} down`}
                        disabled={index() === groups().length - 1} onClick={() => moveProvider(index(), 1)}><ChevronDown size={MOVE_ICON_SIZE} /></button>
                    </div>
                  </Show>
                </li>
              )}</For>
            </ol>
          </div>
          <p class="secondary settings-footnote">Applies to Quota pools, accounts, and Live Activity.</p>
        </section>

        <For each={multiAccountGroups()}>{(group) => (
          <section class="settings-group" aria-labelledby={`order-accounts-${group.id}`}>
            <div class="section-head">
              <h2 id={`order-accounts-${group.id}`} class="section-label order-section-title">
                <span class="order-glyph" aria-hidden="true"><ProviderGlyph provider={group.id} size="sm" /></span>
                {providerLabel(group.id)} accounts
              </h2>
            </div>
            <div class="card settings-rows">
              <ol class="desktops">
                <For each={group.accounts}>{(account, index) => (
                  <li class="desktop order-row">
                    <div class="desktop-info">
                      <span class="desktop-rank" aria-hidden="true">{index() + 1}</span>
                      <div class="desktop-text">
                        <strong>{account.label}</strong>
                        <Show when={account.plan}><span class="secondary">{account.plan}</span></Show>
                      </div>
                    </div>
                    <div class="desktop-actions">
                      <button type="button" class="icon-button" aria-label={`Move ${account.label} up`}
                        disabled={index() === 0} onClick={() => moveAccount(group.id, index(), -1)}><ChevronUp size={MOVE_ICON_SIZE} /></button>
                      <button type="button" class="icon-button" aria-label={`Move ${account.label} down`}
                        disabled={index() === group.accounts.length - 1} onClick={() => moveAccount(group.id, index(), 1)}><ChevronDown size={MOVE_ICON_SIZE} /></button>
                    </div>
                  </li>
                )}</For>
              </ol>
            </div>
          </section>
        )}</For>
        <Show when={groups().length > 0 && multiAccountGroups().length === 0}>
          <p class="secondary settings-footnote">Account order appears here when a provider has multiple accounts.</p>
        </Show>
      </div>
    </>
  );
}
