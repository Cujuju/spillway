import { createMemo, createSignal, For, Show } from 'solid-js';
import { MOBILE_RANGES, type MobileRange, type MobileSnapshot } from '@shared/mobileCompanion';
import { accountKey, type KeyScope } from '@shared/activityScope';
import { providerLabel } from '@shared/trayValues';
import { ProviderGlyph } from '@/components/ui';
import { accountGroups, setScopeKeys } from '@/lib/accountScope';
import Check from 'lucide-solid/icons/check';
import ChevronDown from 'lucide-solid/icons/chevron-down';
import SlidersHorizontal from 'lucide-solid/icons/sliders-horizontal';

const ICON_SIZE = 18;
export const RANGE_LABEL: Record<MobileRange, string> = { '24h': '24 hours', '7d': '7 days', '30d': '30 days', '90d': '90 days' };

/** Providers and account keys to show; null shows every one. */
export interface ActivityFilter { providers: KeyScope; accounts: KeyScope }
export const NO_FILTER: ActivityFilter = { providers: null, accounts: null };

/** Older desktops send buckets without accounts, so an account filter carried over from a newer one is ignored. */
export function filterBuckets(snapshot: MobileSnapshot, filter: ActivityFilter): MobileSnapshot['buckets'] {
  const accounts = snapshot.activityAccounts ? filter.accounts : null;
  if (!filter.providers && !accounts) return snapshot.buckets;
  return snapshot.buckets.filter((row) => (filter.providers?.includes(row.provider) ?? true)
    && (accounts?.includes(accountKey(row.authIndex)) ?? true));
}

export function ActivityToolbar(props: {
  range: MobileRange;
  pending: boolean;
  onRange: (range: MobileRange) => void;
  filtered: boolean;
  onFilters: () => void;
}) {
  const [open, setOpen] = createSignal(false);
  const pick = (range: MobileRange) => { setOpen(false); if (range !== props.range) props.onRange(range); };
  return (
    <div class="activity-toolbar">
      <div class="range-picker">
        <button class="toolbar-button" aria-haspopup="menu" aria-expanded={open()} aria-busy={props.pending} onClick={() => setOpen(!open())}>
          {RANGE_LABEL[props.range]}<ChevronDown size={ICON_SIZE} aria-hidden="true" />
        </button>
        <Show when={open()}>
          <div class="popover-scrim" onClick={() => setOpen(false)} />
          <div class="range-menu" role="menu" aria-label="Activity range">
            <For each={MOBILE_RANGES}>{(option) => (
              <button role="menuitemradio" aria-checked={props.range === option} onClick={() => pick(option)}>
                {RANGE_LABEL[option]}<Show when={props.range === option}><Check size={ICON_SIZE} aria-hidden="true" /></Show>
              </button>
            )}</For>
          </div>
        </Show>
      </div>
      <button class="toolbar-button icon-only" classList={{ active: props.filtered }} aria-label={props.filtered ? 'Filter activity, filtered' : 'Filter activity'} onClick={() => props.onFilters()}>
        <SlidersHorizontal size={ICON_SIZE} aria-hidden="true" />
      </button>
    </div>
  );
}

export function FilterSheet(props: { snapshot: MobileSnapshot; filter: ActivityFilter; onFilter: (filter: ActivityFilter) => void; onClose: () => void }) {
  const providers = createMemo(() => [...new Set([
    ...props.snapshot.buckets.map((row) => row.provider),
    ...(props.snapshot.activityAccounts ?? []).map((account) => account.provider),
  ])].sort((a, b) => providerLabel(a).localeCompare(providerLabel(b))));
  // Older desktops send buckets without accounts; account filtering needs their labels.
  // Scoped before grouping, so each provider's unlabeled buckets land under that provider.
  const groups = createMemo(() => {
    const accounts = props.snapshot.activityAccounts;
    if (!accounts) return [];
    const inScope = (row: { provider: string }) => props.filter.providers?.includes(row.provider) ?? true;
    // Null scope: a selected key from another provider must not appear as a raw row here.
    return accountGroups(accounts.filter(inScope), props.snapshot.buckets.filter(inScope), null);
  });
  const allAccounts = createMemo(() => props.snapshot.activityAccounts
    ? accountGroups(props.snapshot.activityAccounts, props.snapshot.buckets, null).flatMap((group) => group.accounts.map((a) => a.key))
    : []);
  // No chip pressed shows every provider; pressed chips narrow to those providers.
  const providerOn = (id: string) => props.filter.providers?.includes(id) ?? false;
  const accountOn = (key: string) => props.filter.accounts?.includes(key) ?? true;
  const toggleProvider = (id: string) => {
    const next = providerOn(id) ? props.filter.providers!.filter((p) => p !== id) : [...props.filter.providers ?? [], id];
    props.onFilter({ ...props.filter, providers: next.length ? next : null });
  };
  const toggleAccount = (key: string) =>
    props.onFilter({ ...props.filter, accounts: setScopeKeys(props.filter.accounts, [key], !accountOn(key), allAccounts()) });
  const filtered = () => props.filter.providers !== null || props.filter.accounts !== null;

  return (
    <div class="sheet-layer">
      <div class="sheet-backdrop" onClick={() => props.onClose()} />
      <section class="sheet" role="dialog" aria-modal="true" aria-label="Filter activity">
        <div class="sheet-head">
          <button class="text-button" disabled={!filtered()} onClick={() => props.onFilter(NO_FILTER)}>Reset</button>
          <h2>Filter</h2>
          <button class="text-button strong" onClick={() => props.onClose()}>Done</button>
        </div>
        <div class="sheet-body">
          <h3 class="group-label">Providers</h3>
          <div class="chips">
            <For each={providers()}>{(id) => (
              <button class="chip" aria-pressed={providerOn(id)} onClick={() => toggleProvider(id)}>
                <ProviderGlyph provider={id} size="sm" />{providerLabel(id)}
              </button>
            )}</For>
          </div>
          <Show when={groups().length}>
            <h3 class="group-label">Accounts</h3>
            <div class="card choice-list">
              <For each={groups()}>{(group) => (
                <For each={group.accounts}>{(account) => (
                  <button class="choice" role="checkbox" aria-checked={accountOn(account.key)} onClick={() => toggleAccount(account.key)}>
                    <Show when={group.provider}><ProviderGlyph provider={group.provider} size="sm" /></Show>
                    <span class="choice-label">{account.label}</span>
                    <Show when={accountOn(account.key)}><Check size={ICON_SIZE} aria-hidden="true" /></Show>
                  </button>
                )}</For>
              )}</For>
            </div>
          </Show>
        </div>
      </section>
    </div>
  );
}
