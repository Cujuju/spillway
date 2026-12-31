import { createMemo, For, Match, Show, Switch } from 'solid-js';
import { isEarlyResetDismissed } from '@shared/earlyResets';
import type { MobileAccount, MobileQuotaPool, MobileSnapshot } from '@shared/mobileCompanion';
import {
  accountOrderKey,
  DASHBOARD_POOLS_SECTION,
  defaultDashboardSections,
  orderAccounts,
  orderDashboardSections,
  orderProviderQuotaPools,
  orderProviders,
  providerSectionId,
  sectionProviderId,
  type MobileDisplayOrder,
  type QuotaActivityStyle,
} from '@shared/mobileQuotaActivity';
import { PACE_TONE, paceText, windowPace, type WindowPace } from '@shared/pace';
import { providerLabel } from '@shared/trayValues';
import { EarlyResetBanner } from '@/components/EarlyResetBanner';
import { ProviderGlyph } from '@/components/ui';
import { dateTime, quotaPercent } from '@/lib/format';
import { isString, persistedSignal } from '@/lib/persisted';
import { isExhausted, quotaColor } from '@/lib/quotaColor';
import { providerVar } from '@/lib/providers';
import { dashboardProviders } from '@/lib/poolWindows';
import { desktop } from './desktop';
import { DelayNotice } from './Overview';
import { earlyResetBannerItems } from './quotaGraphData';
import { ResetChip } from './ResetSettings';

const FULL_QUOTA = 100;
const MAX_DISMISSED_EARLY_RESETS = 50;
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);

/** Signed gap to even pace, as on the desktop's account rows. */
function PaceMark(props: { pace: WindowPace }) {
  const text = () => paceText(props.pace);
  return <span class={`pace-mark ${PACE_TONE[props.pace.state]}`} role="img" aria-label={text().title}>{text().mark}</span>;
}

/** Even pace on a bar that shows quota left. */
function PaceTick(props: { pace: WindowPace }) {
  return <span class="pace-tick" style={{ left: `${FULL_QUOTA - props.pace.elapsedPercent}%` }} />;
}

function MeterBand(props: {
  label: string;
  left: number | null;
  usedPercent: number | null;
  exhausted?: boolean;
  capped?: boolean;
  scoped?: boolean;
  meta?: string;
  valueLabel?: string;
  compact?: boolean;
  pace?: WindowPace | null;
}) {
  const fillWidth = () => (props.left === null || props.exhausted || props.capped ? 0 : Math.min(FULL_QUOTA, Math.max(0, props.left)));
  const color = () => quotaColor(props.usedPercent, !!props.exhausted);
  const reading = () => {
    if (props.capped) return '0%';
    if (props.left === null) return props.exhausted ? '0%' : '—';
    return quotaPercent(props.left);
  };
  return (
    <div class="meter-band" classList={{ compact: !!props.compact, capped: !!props.capped }}>
      <Show when={fillWidth() > 0}>
        <div class="meter-wash" aria-hidden="true" style={{ width: `${fillWidth()}%`, background: color() }} />
      </Show>
      <span class="meter-label">{props.label}</span>
      <Show when={props.scoped}><span class="scoped-tag">Scoped</span></Show>
      <Show when={props.meta}><span class="meter-meta">{props.meta}</span></Show>
      <Show when={props.pace}>{(pace) => <PaceMark pace={pace()} />}</Show>
      <strong class="meter-pct" classList={{ critical: !!props.exhausted && !props.capped }} aria-label={props.valueLabel}>
        {reading()}
      </strong>
      <div class="meter-bar-bg" aria-hidden="true">
        <Show when={fillWidth() > 0}>
          <div class="meter-bar" style={{ width: `${fillWidth()}%`, background: color() }} />
        </Show>
        <Show when={props.pace}>{(pace) => <PaceTick pace={pace()} />}</Show>
      </div>
    </div>
  );
}

function CapsuleBar(props: {
  label: string;
  left: number | null;
  usedPercent: number | null;
  exhausted?: boolean;
  capped?: boolean;
  scoped?: boolean;
  meta?: string;
  valueLabel?: string;
  compact?: boolean;
  pace?: WindowPace | null;
}) {
  const fillWidth = () => (props.left === null || props.exhausted || props.capped ? 0 : Math.min(FULL_QUOTA, Math.max(0, props.left)));
  const color = () => quotaColor(props.usedPercent, !!props.exhausted);
  const reading = () => {
    if (props.capped) return '0%';
    if (props.left === null) return props.exhausted ? '0%' : '—';
    return quotaPercent(props.left);
  };
  return (
    <div class="capsule-row" classList={{ compact: !!props.compact, capped: !!props.capped }}>
      <div class="capsule-head">
        <span class="meter-label">{props.label}</span>
        <Show when={props.scoped}><span class="scoped-tag">Scoped</span></Show>
        <Show when={props.meta}><span class="meter-meta">{props.meta}</span></Show>
        <Show when={props.pace}>{(pace) => <PaceMark pace={pace()} />}</Show>
        <strong class="meter-pct" classList={{ critical: !!props.exhausted && !props.capped }} aria-label={props.valueLabel}>
          {reading()}
        </strong>
      </div>
      <div class="capsule-track" aria-hidden="true">
        <Show when={fillWidth() > 0}>
          <div class="capsule-fill" style={{ width: `${fillWidth()}%`, background: color() }} />
        </Show>
        <Show when={props.pace}>{(pace) => <PaceTick pace={pace()} />}</Show>
      </div>
    </div>
  );
}

function Limit(props: { limit: MobileAccount['windows'][number]; at: number; style: QuotaActivityStyle }) {
  const limit = () => props.limit;
  const capped = () => !!limit().capped;
  const exhausted = () => capped() || isExhausted(limit().usedPercent, limit().status === 'rejected');
  const left = () => {
    if (capped()) return 0;
    const used = limit().usedPercent;
    return used === null ? null : Math.min(FULL_QUOTA, Math.max(0, FULL_QUOTA - used));
  };
  const pace = () => (capped() ? null : windowPace({ ...limit(), durationMs: limit().durationMs ?? null }, props.at));
  const meta = () => {
    const reset = limit().resetsAt ? dateTime(limit().resetsAt!) : '';
    if (capped()) return reset ? `Resets ${reset}` : undefined;
    if (exhausted()) return reset ? `Limit reached · ${reset}` : 'Limit reached';
    if (left() === null) return reset ? `Awaiting data · ${reset}` : 'Awaiting data';
    return reset ? `Resets ${reset}` : undefined;
  };
  const valueLabel = () => {
    if (capped()) return '0% left, capped by longer limit';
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
        capped={capped()}
        scoped={limit().scoped}
        pace={pace()}
        meta={meta()}
        valueLabel={valueLabel()}
      />
    }>
      <MeterBand
        label={limit().label}
        left={left()}
        usedPercent={limit().usedPercent}
        exhausted={exhausted()}
        capped={capped()}
        scoped={limit().scoped}
        pace={pace()}
        meta={meta()}
        valueLabel={valueLabel()}
      />
    </Show>
  );
}

function PoolReading(props: { label: string; pool: MobileQuotaPool | null | undefined; capped?: boolean; style: QuotaActivityStyle }) {
  const left = () => (props.capped ? 0 : props.pool ? Math.min(FULL_QUOTA, Math.max(0, props.pool.remaining)) : null);
  const exhausted = () => !!props.capped || (left() !== null && left()! <= 0);
  const used = () => left() === null ? null : FULL_QUOTA - left()!;
  const valueLabel = () => (props.capped ? '0% left, capped by weekly limit' : props.pool ? `${quotaPercent(props.pool.remaining)} left` : 'No quota data');
  return (
    <Show when={props.style === 'bands'} fallback={
      <CapsuleBar compact label={props.label} left={left()} usedPercent={used()} exhausted={exhausted()} capped={props.capped} valueLabel={valueLabel()} />
    }>
      <MeterBand compact label={props.label} left={left()} usedPercent={used()} exhausted={exhausted()} capped={props.capped} valueLabel={valueLabel()} />
    </Show>
  );
}

export function Dashboard(props: {
  snapshot: MobileSnapshot;
  order: MobileDisplayOrder;
  onOpenResets?: () => void;
}) {
  const poolStyle = () => props.order.poolStyle ?? 'bands';
  const accountStyle = () => props.order.accountStyle ?? 'bands';
  const [dismissedEarly, setDismissedEarly] = persistedSignal<string[]>('mobile.graphs.dismissedEarlyResets', [], isStringArray);
  const earlyItemKey = (item: { accountId: string; windowKey: string; newResetAt: number; t: number; inPlace?: boolean }) =>
    item.inPlace ? `${item.accountId}\0${item.windowKey}\0${item.newResetAt}\0${item.t}` : `${item.accountId}\0${item.windowKey}\0${item.newResetAt}`;
  const earlyItems = createMemo(() => {
    const legacyDismissed = new Set(dismissedEarly());
    const synced = props.snapshot.dismissedEarlyResets ?? [];
    return earlyResetBannerItems(props.snapshot.quotaGraphs, null).filter(
      (item) => !legacyDismissed.has(earlyItemKey(item)) && !isEarlyResetDismissed(synced, {
        provider: item.provider,
        accountKey: item.accountKey,
        fallbackKeys: [item.accountId],
        windowKey: item.windowKey,
        resetAt: item.newResetAt,
        detectedAt: item.t,
        inPlace: item.inPlace,
      }),
    );
  });
  const dismissEarly = () => {
    const items = earlyItems();
    if (!items.length) return;
    setDismissedEarly([...new Set([...dismissedEarly(), ...items.map(earlyItemKey)])].slice(-MAX_DISMISSED_EARLY_RESETS));
    void desktop.dismissEarlyResets(items.map((i) => ({
      provider: i.provider,
      accountKey: i.accountKey,
      credentialId: i.accountId,
      windowKey: i.windowKey,
      resetAt: i.newResetAt,
      ...(i.inPlace ? { detectedAt: i.t, inPlace: true } : {}),
    })));
  };
  const defaultProviders = createMemo(() => dashboardProviders(props.snapshot.accounts).map(({ id }) => id));
  const providers = createMemo(() => orderProviders(defaultProviders(), props.order.providers));
  const poolRows = createMemo(() => {
    const rows = props.snapshot.providerQuotaPools ?? [];
    const active = new Set(providers());
    const visible = rows.filter((row) => active.has(row.provider));
    return orderProviderQuotaPools(visible, providers());
  });
  const groupsByProvider = createMemo(() => new Map(providers().map((id) => [
    id,
    orderAccounts(props.snapshot.accounts.filter((account) => account.provider === id), props.order.accounts[id]),
  ])));
  const availableSections = createMemo(() => {
    const base = defaultDashboardSections(providers());
    return poolRows().length > 0 ? base : base.filter((id) => id !== DASHBOARD_POOLS_SECTION);
  });
  const sections = createMemo(() => orderDashboardSections(availableSections(), props.order.sections));

  return (
    <>
      <Show when={props.snapshot.proxyState !== 'running'}>
        <div class="notice">Desktop proxy is offline. Quota readings may be out of date.</div>
      </Show>
      <Show when={props.snapshot.delayed?.poolEstimates}>{(delay) => <DelayNotice part="pool estimates" delay={delay()} />}</Show>
      <EarlyResetBanner items={earlyItems()} onDismiss={dismissEarly} />
      <Show when={!poolRows().length && props.snapshot.quotaAt}>
        {(at) => <p class="secondary quota-as-of">Quota read {dateTime(at())}</p>}
      </Show>
      <For
        each={sections()}
        fallback={<div class="card empty">{props.snapshot.quotaAt ? 'No active subscription accounts.' : 'Waiting for the first quota reading from Spillway.'}</div>}
      >
        {(sectionId) => (
          <Switch>
            <Match when={sectionId === DASHBOARD_POOLS_SECTION && poolRows().length > 0}>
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
                      <For each={row.columns}>{(column) => <PoolReading label={column.label} pool={column.pool} capped={column.capped} style={poolStyle()} />}</For>
                    </div>
                  </div>
                )}</For>
              </section>
            </Match>

            <Match when={sectionProviderId(sectionId)}>
              {(pid) => {
                const accounts = () => groupsByProvider().get(pid()) ?? [];
                const keyedAccounts = createMemo(() => {
                  const counts = new Map<string, number>();
                  return accounts().map((account) => {
                    const base = accountOrderKey(account);
                    const seen = counts.get(base) ?? 0;
                    counts.set(base, seen + 1);
                    return { key: seen ? `${base}\0${seen}` : base, account };
                  });
                });
                const accountKeys = createMemo(() => keyedAccounts().map(({ key }) => key));
                const accountByKey = createMemo(() => new Map(keyedAccounts().map(({ key, account }) => [key, account])));
                return (
                  <Show when={accountKeys().length > 0}>
                    <section class="quota-group" style={{ '--group-color': providerVar(pid()) }} data-section={providerSectionId(pid())}>
                      <h2 class="provider-title">
                        <span aria-hidden="true"><ProviderGlyph provider={pid()} /></span>
                        {providerLabel(pid())}
                        <span>{accountKeys().length} {accountKeys().length === 1 ? 'account' : 'accounts'}</span>
                      </h2>
                      <div class="card provider-card">
                        <For each={accountKeys()}>{(key) => {
                          const account = () => accountByKey().get(key);
                          return (
                            <Show when={account()}>
                              {(acc) => (
                                <div class="account">
                                  <div class="line account-head">
                                    <h3>{acc().label}</h3>
                                    <div class="account-head-tail">
                                      <ResetChip account={acc()} at={props.snapshot.fetchedAt} onOpen={props.onOpenResets} />
                                      <Show when={acc().plan}><span class="plan">{acc().plan}</span></Show>
                                    </div>
                                  </div>
                                  <div class="limit-bands" classList={{ bars: accountStyle() === 'bars' }}>
                                    <For each={acc().windows} fallback={<p class="secondary">No quota limits available.</p>}>{(limit) => <Limit limit={limit} at={props.snapshot.fetchedAt} style={accountStyle()} />}</For>
                                  </div>
                                </div>
                              )}
                            </Show>
                          );
                        }}</For>
                      </div>
                    </section>
                  </Show>
                );
              }}
            </Match>
          </Switch>
        )}
      </For>
    </>
  );
}
