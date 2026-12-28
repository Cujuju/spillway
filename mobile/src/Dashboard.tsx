import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js';
import type { MobileAccount, MobileAccountGraph, MobileQuotaPool, MobileSnapshot } from '@shared/mobileCompanion';
import {
  accountOrderKey,
  DASHBOARD_FIVE_HOUR_GRAPH_SECTION,
  DASHBOARD_POOLS_SECTION,
  DASHBOARD_WEEKLY_GRAPH_SECTION,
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
import { providerLabel } from '@shared/trayValues';
import { ProviderGlyph } from '@/components/ui';
import { dateTime, quotaPercent } from '@/lib/format';
import ChartLine from 'lucide-solid/icons/chart-line';
import ChevronUp from 'lucide-solid/icons/chevron-up';
import { isExhausted, quotaColor } from '@/lib/quotaColor';
import { providerVar } from '@/lib/providers';
import { dashboardProviders } from '@/lib/poolWindows';
import { MobilePastWindows } from './MobilePastWindows';
import { DelayNotice } from './Overview';
import { MobileQuotaChart } from './MobileQuotaChart';
import { QuotaGraphCard } from './QuotaGraphCard';
import { ResetChip } from './ResetSettings';
import {
  buildAccountChartSeries,
  durationLineId,
  earlyResetMarkersForAccount,
  FIVE_HOUR_MS,
  HOUR_MS,
  POOL_FULL,
  poolLinesFor,
  WEEK_MS,
} from './quotaGraphData';

const FULL_QUOTA = 100;
const INLINE_ACCOUNT_CHART_HEIGHT = 164;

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
      <strong class="meter-pct" classList={{ critical: !!props.exhausted && !props.capped }} aria-label={props.valueLabel}>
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
  capped?: boolean;
  scoped?: boolean;
  meta?: string;
  valueLabel?: string;
  compact?: boolean;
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
        <strong class="meter-pct" classList={{ critical: !!props.exhausted && !props.capped }} aria-label={props.valueLabel}>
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
  const capped = () => !!limit().capped;
  const exhausted = () => capped() || isExhausted(limit().usedPercent, limit().status === 'rejected');
  const left = () => {
    if (capped()) return 0;
    const used = limit().usedPercent;
    return used === null ? null : Math.min(FULL_QUOTA, Math.max(0, FULL_QUOTA - used));
  };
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

function InlineAccountGraph(props: {
  account: MobileAccountGraph;
  snapshot: MobileSnapshot;
}) {
  const [tab, setTab] = createSignal<'remaining' | 'past'>('remaining');
  const graphs = () => props.snapshot.quotaGraphs!;
  const series = createMemo(() => buildAccountChartSeries(props.account, providerVar(props.account.provider)));
  const markers = createMemo(() => earlyResetMarkersForAccount(graphs(), props.account, providerVar(props.account.provider)));
  const from = () => {
    const longest = props.account.windows[0]?.durationMs;
    return longest ? graphs().now - longest : graphs().now - graphs().drainLookbackHours * HOUR_MS;
  };
  return (
    <div class="account-graph-drawer">
      <div class="qg-controls">
        <div class="qg-seg" role="group" aria-label={`${props.account.label} graph view`}>
          <button type="button" aria-pressed={tab() === 'remaining'} onClick={() => setTab('remaining')}>Remaining</button>
          <button type="button" aria-pressed={tab() === 'past'} onClick={() => setTab('past')}>Past windows</button>
        </div>
      </div>
      <Show
        when={tab() === 'remaining'}
        fallback={
          <MobilePastWindows
            entries={props.account.windows[0]?.pastTimeline ?? []}
            windowLabel={props.account.windows[0]?.label ?? 'quota'}
            maxGapMs={graphs().maxGapMs}
            color={providerVar(props.account.provider)}
          />
        }
      >
        <MobileQuotaChart
          series={series()}
          markers={markers()}
          from={from()}
          to={graphs().now}
          now={graphs().now}
          yMax={() => POOL_FULL}
          yLabel={(v) => `${Math.round(v)}%`}
          ariaLabel={`${props.account.label} remaining quota chart`}
          height={INLINE_ACCOUNT_CHART_HEIGHT}
        />
      </Show>
    </div>
  );
}

export function Dashboard(props: {
  snapshot: MobileSnapshot;
  order: MobileDisplayOrder;
  onOrderChange: (next: MobileDisplayOrder) => void;
  onOpenResets?: () => void;
}) {
  const [expandedAccount, setExpandedAccount] = createSignal<string | null>(null);
  const poolStyle = () => props.order.poolStyle ?? 'bands';
  const accountStyle = () => props.order.accountStyle ?? 'bands';
  const graphs = () => props.snapshot.quotaGraphs;
  const defaultProviders = createMemo(() => dashboardProviders(props.snapshot.accounts).map(({ id }) => id));
  const providers = createMemo(() => orderProviders(defaultProviders(), props.order.providers));
  const poolRows = createMemo(() => {
    const rows = props.snapshot.providerQuotaPools ?? [];
    const active = new Set(providers());
    const visible = rows.filter((row) => active.has(row.provider));
    return orderProviderQuotaPools(visible, providers());
  });
  const weeklyLineId = createMemo(() => durationLineId(graphs(), WEEK_MS));
  const fiveHourLineId = createMemo(() => durationLineId(graphs(), FIVE_HOUR_MS));
  const weeklyLines = createMemo(() => poolLinesFor(graphs(), weeklyLineId(), null, providers()));
  const fiveHourLines = createMemo(() => poolLinesFor(graphs(), fiveHourLineId(), null, providers()));
  const accountGraphById = createMemo(() => new Map((graphs()?.accounts ?? []).map((a) => [a.id, a])));
  const groupsByProvider = createMemo(() => new Map(providers().map((id) => [
    id,
    orderAccounts(props.snapshot.accounts.filter((account) => account.provider === id), props.order.accounts[id]),
  ])));
  const availableSections = createMemo(() => {
    const base = defaultDashboardSections(providers(), weeklyLines().length > 0, fiveHourLines().length > 0);
    return poolRows().length > 0 ? base : base.filter((id) => id !== DASHBOARD_POOLS_SECTION);
  });
  const sections = createMemo(() => orderDashboardSections(availableSections(), props.order.sections));
  const collapsed = createMemo(() => new Set(props.order.collapsedGraphs ?? []));

  const toggleGraphCollapse = (sectionId: string) => {
    const current = new Set(props.order.collapsedGraphs ?? []);
    if (current.has(sectionId)) current.delete(sectionId);
    else current.add(sectionId);
    props.onOrderChange({ ...props.order, collapsedGraphs: [...current] });
  };

  return (
    <>
      <Show when={props.snapshot.proxyState !== 'running'}>
        <div class="notice">Desktop proxy is offline. Quota readings may be out of date.</div>
      </Show>
      <Show when={props.snapshot.delayed?.poolEstimates}>{(delay) => <DelayNotice part="pool estimates" delay={delay()} />}</Show>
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

            <Match when={sectionId === DASHBOARD_WEEKLY_GRAPH_SECTION && graphs() && weeklyLines().length > 0}>
              <QuotaGraphCard
                title="Weekly quota"
                graphs={graphs()!}
                lines={weeklyLines()}
                defaultForecastHours={graphs()!.forecastHours}
                collapsed={collapsed().has(DASHBOARD_WEEKLY_GRAPH_SECTION)}
                onToggleCollapse={() => toggleGraphCollapse(DASHBOARD_WEEKLY_GRAPH_SECTION)}
              />
            </Match>

            <Match when={sectionId === DASHBOARD_FIVE_HOUR_GRAPH_SECTION && graphs() && fiveHourLines().length > 0}>
              <QuotaGraphCard
                title="5-hour quota"
                graphs={graphs()!}
                lines={fiveHourLines()}
                defaultForecastHours={Math.min(graphs()!.forecastHours, 24)}
                collapsed={collapsed().has(DASHBOARD_FIVE_HOUR_GRAPH_SECTION)}
                onToggleCollapse={() => toggleGraphCollapse(DASHBOARD_FIVE_HOUR_GRAPH_SECTION)}
              />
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
                          const graph = () => {
                            const id = account()?.id;
                            return id ? accountGraphById().get(id) : undefined;
                          };
                          const open = () => {
                            const id = account()?.id;
                            return !!id && expandedAccount() === id;
                          };
                          return (
                            <Show when={account()}>
                              {(acc) => (
                                <div class="account">
                                  <div class="line account-head">
                                    <h3>{acc().label}</h3>
                                    <div class="account-head-tail">
                                      <ResetChip account={acc()} at={props.snapshot.fetchedAt} onOpen={props.onOpenResets} />
                                      <Show when={acc().plan}><span class="plan">{acc().plan}</span></Show>
                                      <Show when={graph()}>
                                        <button
                                          type="button"
                                          class="account-graph-toggle"
                                          aria-expanded={open()}
                                          aria-label={open() ? `Hide ${acc().label} graph` : `Show ${acc().label} graph`}
                                          onClick={() => setExpandedAccount(open() ? null : (acc().id ?? null))}
                                        >
                                          <Show when={open()} fallback={<ChartLine size={14} />}><ChevronUp size={14} /></Show>
                                        </button>
                                      </Show>
                                    </div>
                                  </div>
                                  <div class="limit-bands" classList={{ bars: accountStyle() === 'bars' }}>
                                    <For each={acc().windows} fallback={<p class="secondary">No quota limits available.</p>}>{(limit) => <Limit limit={limit} style={accountStyle()} />}</For>
                                  </div>
                                  <Show when={open() && graph()}>
                                    {(accGraph) => <InlineAccountGraph account={accGraph()} snapshot={props.snapshot} />}
                                  </Show>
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
