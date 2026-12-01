import { createMemo, createSignal, For, Show } from 'solid-js';
import type { MobileAccount, MobileQuotaPool, MobileSnapshot } from '@shared/mobileCompanion';
import { providerLabel } from '@shared/trayValues';
import { ProviderGlyph } from '@/components/ui';
import { dateTime, quotaPercent } from '@/lib/format';
import { isExhausted, quotaColor } from '@/lib/quotaColor';
import { providerVar } from '@/lib/providers';
import { dashboardProviders } from '@/lib/poolWindows';

const FULL_QUOTA = 100;

function Limit(props: { limit: MobileAccount['windows'][number] }) {
  const limit = () => props.limit;
  const exhausted = () => isExhausted(limit().usedPercent, limit().status === 'rejected');
  const percent = () => exhausted() ? FULL_QUOTA : Math.min(FULL_QUOTA, Math.max(0, limit().usedPercent ?? 0));
  return (
    <div class="limit">
      <div class="line"><span>{limit().label}</span><strong>{exhausted() ? 'Limit reached' : limit().usedPercent === null ? 'Awaiting data' : `${quotaPercent(limit().usedPercent!)} used`}</strong></div>
      <div class="quota-track" aria-hidden="true">
        <div style={{ width: `${percent()}%`, background: quotaColor(limit().usedPercent, exhausted()) }} />
      </div>
      <div class="secondary limit-meta">
        <Show when={limit().resetsAt}>{(reset) => <span>Resets {dateTime(reset())}</span>}</Show>
        <Show when={limit().scoped}><span>Scoped limit</span></Show>
      </div>
    </div>
  );
}

function PoolWindow(props: { label: string; pool: MobileQuotaPool | null }) {
  const remaining = () => Math.min(FULL_QUOTA, Math.max(0, props.pool?.remaining ?? 0));
  return (
    <div class="pool-window">
      <span>{props.label}</span>
      <Show when={props.pool} fallback={<small>No quota data</small>}>
        <strong>{quotaPercent(remaining())} <small>left</small></strong>
        <div class="quota-track" aria-hidden="true">
          <div style={{ width: `${remaining()}%`, background: quotaColor(FULL_QUOTA - remaining(), false) }} />
        </div>
      </Show>
    </div>
  );
}

function ProviderValue(props: { label: string; pool: MobileQuotaPool | null | undefined }) {
  return (
    <span class="provider-pool-value">
      <small>{props.label}</small>
      <strong aria-label={props.pool ? `${quotaPercent(props.pool.remaining)} left` : 'No quota data'}>
        {props.pool ? quotaPercent(props.pool.remaining) : '—'}
      </strong>
    </span>
  );
}

export function Dashboard(props: { snapshot: MobileSnapshot }) {
  const [provider, setProvider] = createSignal<string | null>(null);
  const providers = createMemo(() => dashboardProviders(props.snapshot.accounts).map(({ id }) => id));
  const chosen = () => providers().includes(provider() ?? '') ? provider() : null;
  const groups = createMemo(() => providers().filter((id) => !chosen() || chosen() === id).map((id) => ({
    id, accounts: props.snapshot.accounts.filter((account) => account.provider === id),
  })));
  return (
    <>
      <Show when={props.snapshot.quotaPools}>{(pools) => (
        <section class="card pool" aria-label="Shared quota pool">
          <h2>Shared quota pool</h2>
          <div class="pool-windows">
            <PoolWindow label="5-hour" pool={pools().fiveHour} />
            <PoolWindow label="Weekly" pool={pools().weekly} />
          </div>
        </section>
      )}</Show>
      <Show when={props.snapshot.providerQuotaPools && providers().length}>
        <section class="card provider-pools" aria-label="Quota remaining by provider">
          <For each={providers()}>{(id) => {
            const pool = () => props.snapshot.providerQuotaPools?.find((row) => row.provider === id);
            return (
              <div class="provider-pool-row">
                <span class="provider-pool-name"><span aria-hidden="true"><ProviderGlyph provider={id} /></span>{providerLabel(id)}</span>
                <For each={pool()?.columns}>{(column) => <ProviderValue label={column.label} pool={column.pool} />}</For>
              </div>
            );
          }}</For>
        </section>
      </Show>
      <Show when={props.snapshot.proxyState !== 'running'}>
        <div class="notice">Desktop proxy is offline. Quota readings may be out of date.</div>
      </Show>
      <Show when={props.snapshot.quotaAt}>{(at) => <p class="secondary quota-as-of">Quota read {dateTime(at())}</p>}</Show>
      <Show when={providers().length > 1}>
        <div class="segments provider-segments" aria-label="Provider">
          <button aria-pressed={chosen() === null} onClick={() => setProvider(null)}>All</button>
          <For each={providers()}>{(id) => <button aria-pressed={chosen() === id} onClick={() => setProvider(id)}>{providerLabel(id)}</button>}</For>
        </div>
      </Show>
      <For each={groups()} fallback={<div class="card empty">{props.snapshot.quotaAt ? 'No active subscription accounts.' : 'Waiting for the first quota reading from Spillway.'}</div>}>
        {(group) => (
          <section class="quota-group" style={{ '--group-color': providerVar(group.id) }}>
            <h2 class="provider-title"><span aria-hidden="true"><ProviderGlyph provider={group.id} /></span>{providerLabel(group.id)} <span>{group.accounts.length} {group.accounts.length === 1 ? 'account' : 'accounts'}</span></h2>
            <div class="card provider-card">
              <For each={group.accounts}>{(account) => (
                <div class="account">
                  <div class="line account-head"><h3>{account.label}</h3><Show when={account.plan}><span class="plan">{account.plan}</span></Show></div>
                  <For each={account.windows} fallback={<p class="secondary">No quota limits available.</p>}>{(limit) => <Limit limit={limit} />}</For>
                </div>
              )}</For>
            </div>
          </section>
        )}
      </For>
    </>
  );
}
