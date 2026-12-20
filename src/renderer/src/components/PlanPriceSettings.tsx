import { createMemo, For, Show } from 'solid-js';
import { bundledPlanPrice, PLAN_PRICES_CHECKED } from '@shared/planPrices';
import { isSubscriptionLogin } from '@shared/planValue';
import type { Credential } from '@shared/types';
import { providerLabel } from '@shared/trayValues';
import RotateCcw from 'lucide-solid/icons/rotate-ccw';
import { dayLabel, usd } from '../lib/format';
import { settings, snapshot, updateSettings } from '../store';
import { ProviderGlyph, NumberField, SettingRow, SettingsGroup } from './ui';

const ICON_PX = 14;
const DOLLAR_DIGITS = 0;

function PriceRow(props: { account: Credential }) {
  const bundled = () => bundledPlanPrice(props.account.provider, props.account.plan?.tier);
  const override = () => settings().activity.planPrices[props.account.id];
  const plan = () => props.account.plan?.label ?? 'Unknown plan';
  const help = () => {
    const base = bundled() === null ? `${plan()}: no bundled price` : `${plan()}: ${usd(bundled()!, DOLLAR_DIGITS)}/mo bundled`;
    return override() === undefined ? base : `${base}. Using your price.`;
  };
  const set = (v: number | undefined) => {
    const id = props.account.id;
    void updateSettings((d) => {
      if (v === undefined) delete d.activity.planPrices[id];
      else d.activity.planPrices[id] = v;
    });
  };
  return (
    <SettingRow label={props.account.label} help={help()}>
      <Show when={override() !== undefined}>
        <button class="btn ghost icon-btn" type="button" title="Use the bundled price" aria-label={`Use the bundled price for ${props.account.label}`} onClick={() => set(undefined)}>
          <RotateCcw size={ICON_PX} />
        </button>
      </Show>
      <NumberField value={override() ?? bundled()} min={0} unit="$/mo" label={`${props.account.label} price per month`} onCommit={(v) => set(Math.max(0, v))} />
    </SettingRow>
  );
}

/** Settings → Plan prices: what each subscription account costs, for Activity → Plans' value multiple. */
export function PlanPriceSettings() {
  // snapshot() is already masked when "Show emails" is off.
  const byProvider = createMemo(() => {
    const groups = new Map<string, Credential[]>();
    for (const c of snapshot()?.credentials ?? []) {
      if (!isSubscriptionLogin(c)) continue;
      groups.set(c.provider, [...(groups.get(c.provider) ?? []), c]);
    }
    return [...groups].sort(([a], [b]) => a.localeCompare(b));
  });
  return (
    <>
      <For each={byProvider()} fallback={<SettingsGroup><p class="list-row-help muted">No subscription logins yet. Add one on the Providers page.</p></SettingsGroup>}>
        {([provider, accounts]) => (
          <SettingsGroup title={<><ProviderGlyph provider={provider} size="sm" />{providerLabel(provider)}</>}>
            <For each={accounts}>{(a) => <PriceRow account={a} />}</For>
          </SettingsGroup>
        )}
      </For>
      <p class="list-row-help muted plan-prices-note">Bundled prices are US monthly list prices, checked {dayLabel(PLAN_PRICES_CHECKED)}. Set your own for annual billing, a team seat, or another currency.</p>
    </>
  );
}
