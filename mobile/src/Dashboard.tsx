import { createMemo, For, Show } from 'solid-js';
import type { MobileAccount, MobileQuotaPool, MobileSnapshot } from '@shared/mobileCompanion';
import {
  orderAccounts,
  orderProviderQuotaPools,
  orderProviders,
  type MobileDisplayOrder,
  type QuotaActivityStyle,
} from '@shared/mobileQuotaActivity';
import { providerLabel } from '@shared/trayValues';
import { ProviderGlyph } from '@/components/ui';
import { dateTime, quotaPercent } from '@/lib/format';
import { isExhausted, quotaColor } from '@/lib/quotaColor';
import { providerVar } from '@/lib/providers';
import { dashboardProviders } from '@/lib/poolWindows';

const FULL_QUOTA = 100;

function MeterBand(props: {
  label: string;
  left: number | null;
  usedPercent: number | null;
  exhausted?: boolean;
  scoped?: boolean;
  meta?: string;
  valueLabel?: string;
  compact?: boolean;
}) {
  const fillWidth = () => (props.left === null || props.exhausted ? 0 : Math.min(FULL_QUOTA, Math.max(0, props.left)));
  const color = () => quotaColor(props.usedPercent, !!props.exhausted);
  const reading = () => {
    if (props.left === null) return props.exhausted ? '0%' : '—';
    return quotaPercent(props.left);
  };
  return (
    <div class="meter-band" classList={{ compact: !!props.compact }}>
      <Show when={fillWidth() > 0}>
        <div class="meter-wash" aria-hidden="true" style={{ width: `${fillWidth()}%`, background: color() }} />
      </Show>
      <span class="meter-label">{props.label}</span>
      <Show when={props.scoped}><span class="scoped-tag">Scoped</span></Show>
      <Show when={props.meta}><span class="meter-meta">{props.meta}</span></Show>
      <strong class="meter-pct" classList={{ critical: !!props.exhausted }} aria-label={props.valueLabel}>
        {reading()}
      </strong>
      <div class="meter-bar-bg" aria-hidden="true">
        <Show when={fillWidth() > 0}>
          <div class="meter-bar" style={{ width: `${fillWidth()}%`, background: color() }} />
        </Show>
      </div>
    </div>
  );
}

function CapsuleBar(props: {
  label: string;
  left: number | null;
  usedPercent: number | null;
  exhausted?: boolean;
  scoped?: boolean;
  meta?: string;
  valueLabel?: string;
  compact?: boolean;
}) {
  const fillWidth = () => (props.left === null || props.exhausted ? 0 : Math.min(FULL_QUOTA, Math.max(0, props.left)));
  const color = () => quotaColor(props.usedPercent, !!props.exhausted);
  const reading = () => {
    if (props.left === null) return props.exhausted ? '0%' : '—';
    return quotaPercent(props.left);
  };
  return (
    <div class="capsule-row" classList={{ compact: !!props.compact }}>
      <div class="capsule-head">
        <span class="meter-label">{props.label}</span>
        <Show when={props.scoped}><span class="scoped-tag">Scoped</span></Show>
        <Show when={props.meta}><span class="meter-meta">{props.meta}</span></Show>
        <strong class="meter-pct" classList={{ critical: !!props.exhausted }} aria-label={props.valueLabel}>
          {reading()}
        </strong>
      </div>
      <div class="capsule-track" aria-hidden="true">
        <Show when={fillWidth() > 0}>
          <div class="capsule-fill" style={{ width: `${fillWidth()}%`, background: color() }} />
        </Show>
      </div>
    </div>
  );
}

function Limit(props: { limit: MobileAccount['windows'][number]; style: QuotaActivityStyle }) {
  const limit = () => props.limit;
  const exhausted = () => isExhausted(limit().usedPercent, limit().status === 'rejected');
  const left = () => {
    const used = limit().usedPercent;
    return used === null ? null : Math.min(FULL_QUOTA, Math.max(0, FULL_QUOTA - used));
  };
  const meta = () => {
    const reset = limit().resetsAt ? dateTime(limit().resetsAt!) : '';
    if (exhausted()) return reset ? `Limit reached · ${reset}` : 'Limit reached';
    if (left() === null) return reset ? `Awaiting data · ${reset}` : 'Awaiting data';
    return reset ? `Resets ${reset}` : undefined;
  };
  const valueLabel = () => {
    const remaining = left();
    if (remaining === null) return exhausted() ? 'Limit reached' : 'Awaiting data';
    return `${quotaPercent(remaining)} left${exhausted() ? ', limit reached' : ''}`;
  };
  return (
    <Show when={props.style === 'bands'} fallback={
      <CapsuleBar
        label={limit().label}
        left={left()}
        usedPercent={limit().usedPercent}
        exhausted={exhausted()}
        scoped={limit().scoped}
        meta={meta()}
        valueLabel={valueLabel()}
      />
    }>
      <MeterBand
        label={limit().label}
        left={left()}
        usedPercent={limit().usedPercent}
        exhausted={exhausted()}
        scoped={limit().scoped}
        meta={meta()}
        valueLabel={valueLabel()}
      />
    </Show>
  );
}

function PoolReading(props: { label: string; pool: MobileQuotaPool | null | undefined; style: QuotaActivityStyle }) {
  const left = () => props.pool ? Math.min(FULL_QUOTA, Math.max(0, props.pool.remaining)) : null;
  const exhausted = () => left() !== null && left()! <= 0;
  const used = () => left() === null ? null : FULL_QUOTA - left()!;
  const valueLabel = () => props.pool ? `${quotaPercent(props.pool.remaining)} left` : 'No quota data';
  return (
    <Show when={props.style === 'bands'} fallback={
      <CapsuleBar compact label={props.label} left={left()} usedPercent={used()} exhausted={exhausted()} valueLabel={valueLabel()} />
    }>
      <MeterBand compact label={props.label} left={left()} usedPercent={used()} exhausted={exhausted()} valueLabel={valueLabel()} />
    </Show>
  );
}

export function Dashboard(props: { snapshot: MobileSnapshot; order: MobileDisplayOrder }) {
  const poolStyle = () => props.order.poolStyle ?? 'bands';
  const accountStyle = () => props.order.accountStyle ?? 'bands';
  const defaultProviders = createMemo(() => dashboardProviders(props.snapshot.accounts).map(({ id }) => id));
  const providers = createMemo(() => orderProviders(defaultProviders(), props.order.providers));
  const poolRows = createMemo(() => {
    const rows = props.snapshot.providerQuotaPools ?? [];
    const active = new Set(providers());
    const visible = rows.filter((row) => active.has(row.provider));
    return orderProviderQuotaPools(visible, providers());
  });
  const groups = createMemo(() => providers().map((id) => ({
    id,
    accounts: orderAccounts(props.snapshot.accounts.filter((account) => account.provider === id), props.order.accounts[id]),
  })));

  return (
    <>
      <Show when={poolRows().length}>
        <section class="card provider-pools" aria-label="Quota remaining by provider">
          <div class="pool-card-head">
            <strong>Quota pools</strong>
            <Show when={props.snapshot.quotaAt}>{(at) => <span class="quota-as-of">Read {dateTime(at())}</span>}</Show>
          </div>
          <For each={poolRows()}>{(row) => (
            <div class="provider-pool-row">
              <span class="provider-pool-name">
                <span aria-hidden="true"><ProviderGlyph provider={row.provider} size="sm" /></span>
                <span class="provider-pool-text">{row.label ?? providerLabel(row.provider)}</span>
              </span>
              <div class="provider-pool-bands" classList={{ single: row.columns.length === 1, bars: poolStyle() === 'bars' }}>
                <For each={row.columns}>{(column) => <PoolReading label={column.label} pool={column.pool} style={poolStyle()} />}</For>
              </div>
            </div>
          )}</For>
        </section>
      </Show>
      <Show when={props.snapshot.proxyState !== 'running'}>
        <div class="notice">Desktop proxy is offline. Quota readings may be out of date.</div>
      </Show>
      <Show when={!poolRows().length && props.snapshot.quotaAt}>
        {(at) => <p class="secondary quota-as-of">Quota read {dateTime(at())}</p>}
      </Show>
      <For each={groups()} fallback={<div class="card empty">{props.snapshot.quotaAt ? 'No active subscription accounts.' : 'Waiting for the first quota reading from Spillway.'}</div>}>
        {(group) => (
          <section class="quota-group" style={{ '--group-color': providerVar(group.id) }}>
            <h2 class="provider-title">
              <span aria-hidden="true"><ProviderGlyph provider={group.id} /></span>
              {providerLabel(group.id)}
              <span>{group.accounts.length} {group.accounts.length === 1 ? 'account' : 'accounts'}</span>
            </h2>
            <div class="card provider-card">
              <For each={group.accounts}>{(account) => (
                <div class="account">
                  <div class="line account-head">
                    <h3>{account.label}</h3>
                    <Show when={account.plan}><span class="plan">{account.plan}</span></Show>
                  </div>
                  <div class="limit-bands" classList={{ bars: accountStyle() === 'bars' }}>
                    <For each={account.windows} fallback={<p class="secondary">No quota limits available.</p>}>{(limit) => <Limit limit={limit} style={accountStyle()} />}</For>
                  </div>
                </div>
              )}</For>
            </div>
          </section>
        )}
      </For>
    </>
  );
}
