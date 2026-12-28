import { createMemo, createSignal, For, Show } from 'solid-js';
import { isEarlyResetDismissed } from '@shared/earlyResets';
import type { MobileAccountGraph, MobileSnapshot } from '@shared/mobileCompanion';
import { orderAccounts, orderProviders, type MobileDisplayOrder } from '@shared/mobileQuotaActivity';
import { RESET_GLYPH } from '@shared/resetTime';
import { providerLabel } from '@shared/trayValues';
import { ProviderGlyph } from '@/components/ui';
import { compactDuration, quotaPercent } from '@/lib/format';
import ChevronDown from 'lucide-solid/icons/chevron-down';
import ChevronLeft from 'lucide-solid/icons/chevron-left';
import { isString, persistedSignal } from '@/lib/persisted';
import { dashboardProviders } from '@/lib/poolWindows';
import { providerVar } from '@/lib/providers';
import { MobilePastWindows } from './MobilePastWindows';
import { MobileQuotaChart } from './MobileQuotaChart';
import { DelayNotice } from './Overview';
import { desktop } from './desktop';
import {
  availableGraphWindows,
  buildAccountChartSeries,
  buildPoolChartSeries,
  defaultGraphLineId,
  drainAxisMax,
  earlyResetBannerItems,
  earlyResetMarkersForAccount,
  earlyResetMarkersForLines,
  FORECAST_HOUR_CHOICES,
  forecastLengthLabel,
  forecastOptionLabel,
  HOUR_MS,
  POOL_FULL,
  poolLinesFor,
} from './quotaGraphData';

const ALL = 'all';
const GRAPHS_TAB_HEIGHT = 224;
const MAX_DISMISSED_EARLY_RESETS = 50;
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);
type PoolMode = 'remaining' | 'drain';
type AccountMode = 'remaining' | 'past';

/** Full desktop Dashboard quota graph parity in a dedicated mobile tab. */
export function Graphs(props: { snapshot: MobileSnapshot; order: MobileDisplayOrder }) {
  const [selectedProvider, setSelectedProvider] = createSignal<string>(ALL);
  const [selectedLine, setSelectedLine] = createSignal<string | null>(null);
  const [poolMode, setPoolMode] = createSignal<PoolMode>('remaining');
  const [accountMode, setAccountMode] = createSignal<AccountMode>('remaining');
  const [pickedForecast, setPickedForecast] = createSignal<number | null>(null);
  const [focusedAccountId, setFocusedAccountId] = createSignal<string | null>(null);
  const [dismissedEarly, setDismissedEarly] = persistedSignal<string[]>('mobile.graphs.dismissedEarlyResets', [], isStringArray);

  const graphs = () => props.snapshot.quotaGraphs;
  const defaultProviders = createMemo(() => dashboardProviders(props.snapshot.accounts).map(({ id }) => id));
  const providers = createMemo(() => orderProviders(defaultProviders(), props.order.providers));
  const multi = () => providers().length > 1;
  const activeProvider = () => {
    const pick = selectedProvider();
    if (pick === ALL && multi()) return ALL;
    if (providers().includes(pick)) return pick;
    return multi() ? ALL : (providers()[0] ?? ALL);
  };
  const providerFilter = () => (activeProvider() === ALL ? null : activeProvider());

  const windows = createMemo(() => availableGraphWindows(graphs(), providerFilter(), providers()));
  const activeLineId = createMemo(() => {
    const list = windows();
    const pick = selectedLine();
    if (pick && list.some((w) => w.value === pick)) return pick;
    return defaultGraphLineId(list);
  });
  const activeWindowLabel = () => windows().find((w) => w.value === activeLineId())?.label ?? 'Quota';

  const lines = createMemo(() => poolLinesFor(graphs(), activeLineId(), providerFilter(), providers()));
  const forecastHours = () => pickedForecast() ?? graphs()?.forecastHours ?? FORECAST_HOUR_CHOICES[2];

  const poolSeries = createMemo(() => {
    const g = graphs();
    if (!g) return [];
    return buildPoolChartSeries(lines(), poolMode(), g.now, forecastHours(), providerVar, providerLabel);
  });
  const poolMarkers = createMemo(() => (poolMode() === 'remaining' ? earlyResetMarkersForLines(graphs(), lines(), providerVar) : []));
  const absentProviders = createMemo(() => {
    const inView = activeProvider() === ALL ? providers() : [activeProvider()];
    const charted = new Set(lines().map((l) => l.provider));
    return inView.filter((id) => !charted.has(id)).map((id) => ({ id, label: providerLabel(id), color: providerVar(id) }));
  });

  const earlyItems = createMemo(() => {
    const legacyDismissed = new Set(dismissedEarly());
    const synced = props.snapshot.dismissedEarlyResets ?? [];
    return earlyResetBannerItems(graphs(), providerFilter()).filter(
      (item) => !legacyDismissed.has(`${item.accountId}\0${item.windowKey}\0${item.newResetAt}`) && !isEarlyResetDismissed(synced, {
        provider: item.provider,
        accountKey: item.accountKey,
        fallbackKeys: [item.accountId],
        windowKey: item.windowKey,
        resetAt: item.newResetAt,
      }),
    );
  });
  const dismissEarly = () => {
    const items = earlyItems();
    if (!items.length) return;
    setDismissedEarly([...new Set([...dismissedEarly(), ...items.map((i) => `${i.accountId}\0${i.windowKey}\0${i.newResetAt}`)])].slice(-MAX_DISMISSED_EARLY_RESETS));
    void desktop.dismissEarlyResets(items.map((i) => ({
      provider: i.provider,
      accountKey: i.accountKey,
      credentialId: i.accountId,
      windowKey: i.windowKey,
      resetAt: i.newResetAt,
    })));
  };

  const accounts = createMemo((): MobileAccountGraph[] => {
    const list = graphs()?.accounts ?? [];
    const filter = providerFilter();
    const scoped = filter ? list.filter((a) => a.provider === filter) : list;
    const byProvider = providers().flatMap((pid) =>
      orderAccounts(scoped.filter((a) => a.provider === pid), props.order.accounts[pid]),
    );
    return byProvider;
  });

  const focusedAccount = createMemo(() => {
    const id = focusedAccountId();
    return id ? accounts().find((a) => a.id === id) ?? null : null;
  });

  const accountSeries = createMemo(() => {
    const acc = focusedAccount();
    return acc ? buildAccountChartSeries(acc, providerVar(acc.provider)) : [];
  });
  const accountMarkers = createMemo(() => {
    const acc = focusedAccount();
    return acc ? earlyResetMarkersForAccount(graphs(), acc, providerVar(acc.provider)) : [];
  });
  const accountFrom = () => {
    const g = graphs();
    const acc = focusedAccount();
    if (!g) return 0;
    const longest = acc?.windows[0]?.durationMs;
    return longest ? g.now - longest : g.now - g.drainLookbackHours * HOUR_MS;
  };

  const pickProvider = (id: string) => {
    setSelectedProvider(id);
    setFocusedAccountId(null);
  };

  const activeGraphs = () => {
    const g = graphs();
    return g && (g.pools.length > 0 || g.accounts.length > 0) ? g : undefined;
  };

  return (
    <Show
      when={activeGraphs()}
      fallback={
        <div class="card empty">
          {props.snapshot.quotaAt
            ? 'No quota history available for graphs yet.'
            : 'Waiting for the first quota reading from Spillway.'}
        </div>
      }
    >
      {(g) => (
        <div class="graphs-page">
          <Show when={props.snapshot.proxyState !== 'running'}>
            <div class="notice">Desktop proxy is offline. Quota graphs may be out of date.</div>
          </Show>
          <Show when={props.snapshot.delayed?.poolEstimates}>{(delay) => <DelayNotice part="pool estimates" delay={delay()} />}</Show>

          <Show when={providers().length > 1}>
            <div class="graphs-pills" role="tablist" aria-label="Filter provider">
              <button
                type="button"
                role="tab"
                class="graph-pill"
                aria-selected={activeProvider() === ALL}
                onClick={() => pickProvider(ALL)}
              >
                All
              </button>
              <For each={providers()}>
                {(pid) => (
                  <button
                    type="button"
                    role="tab"
                    class="graph-pill"
                    style={{ '--pill-color': providerVar(pid) }}
                    aria-selected={activeProvider() === pid}
                    onClick={() => pickProvider(pid)}
                  >
                    <i class="mqc-dot" style={{ background: providerVar(pid) }} />
                    {providerLabel(pid)}
                  </button>
                )}
              </For>
            </div>
          </Show>

          <Show when={earlyItems().length > 0}>
            <div class="notice early-notice">
              <div class="early-notice-text">
                <span class="early-badge">{RESET_GLYPH} Early reset</span>
                <span>
                  {earlyItems()
                    .map((item) => `${providerLabel(item.provider)} reset ${item.label} ${compactDuration(item.aheadByMs)} early`)
                    .join(' · ')}
                </span>
              </div>
              <button type="button" class="text-button" onClick={dismissEarly}>Dismiss</button>
            </div>
          </Show>

          <Show
            when={focusedAccount()}
            fallback={
              <section class="card qg-panel" aria-label="Pool quota graph">
                <div class="qg-controls">
                  <div class="qg-seg" role="group" aria-label="Chart metric">
                    <button type="button" aria-pressed={poolMode() === 'remaining'} onClick={() => setPoolMode('remaining')}>Remaining</button>
                    <button type="button" aria-pressed={poolMode() === 'drain'} onClick={() => setPoolMode('drain')}>Drain rate</button>
                  </div>
                  <Show when={poolMode() === 'remaining'}>
                    <label class="qg-horizon">
                      <span class="sr-only">Forecast horizon</span>
                      <select
                        aria-label="Forecast horizon"
                        value={String(forecastHours())}
                        onChange={(e) => setPickedForecast(Number(e.currentTarget.value))}
                      >
                        <For each={FORECAST_HOUR_CHOICES}>
                          {(h) => <option value={String(h)}>{forecastOptionLabel(h)}</option>}
                        </For>
                      </select>
                      <span class="qg-horizon-badge" aria-hidden="true">{forecastLengthLabel(forecastHours())}</span>
                      <ChevronDown size={13} aria-hidden="true" />
                    </label>
                  </Show>
                </div>

                <Show when={windows().length > 1}>
                  <div class="graphs-pills window-pills" role="tablist" aria-label="Quota window">
                    <For each={windows()}>
                      {(win) => (
                        <button
                          type="button"
                          role="tab"
                          class="graph-pill compact"
                          aria-selected={activeLineId() === win.value}
                          onClick={() => setSelectedLine(win.value)}
                        >
                          {win.label}
                          <Show when={win.scoped}><span class="scoped-dot" aria-hidden="true" /></Show>
                        </button>
                      )}
                    </For>
                  </div>
                </Show>

                <Show when={poolSeries().length > 0} fallback={<p class="secondary qg-empty">No limit data for this window yet.</p>}>
                  <MobileQuotaChart
                    series={poolSeries()}
                    absent={absentProviders()}
                    markers={poolMarkers()}
                    from={g().now - g().drainLookbackHours * HOUR_MS}
                    to={poolMode() === 'remaining' ? g().now + forecastHours() * HOUR_MS : g().now}
                    now={g().now}
                    yMax={poolMode() === 'remaining' ? () => POOL_FULL : drainAxisMax}
                    yLabel={poolMode() === 'remaining' ? (v) => `${Math.round(v)}%` : (v) => `${v.toFixed(1)}%/h`}
                    ariaLabel={`${activeWindowLabel()} ${poolMode() === 'remaining' ? 'remaining quota' : 'drain rate'} chart`}
                    height={GRAPHS_TAB_HEIGHT}
                    showProjectedLegend={poolMode() === 'remaining'}
                  />
                </Show>
              </section>
            }
          >
            {(acc) => (
              <section class="card qg-panel" aria-label={`${acc().label} quota graph`}>
                <div class="qg-account-bar">
                  <button type="button" class="qg-back-btn" onClick={() => setFocusedAccountId(null)}>
                    <ChevronLeft size={16} />Pool
                  </button>
                  <div class="qg-account-ident">
                    <ProviderGlyph provider={acc().provider} size="sm" />
                    <strong class="qg-account-name">{acc().label}</strong>
                    <Show when={acc().plan}><span class="plan">{acc().plan}</span></Show>
                  </div>
                </div>

                <div class="qg-controls">
                  <div class="qg-seg" role="group" aria-label="Account view">
                    <button type="button" aria-pressed={accountMode() === 'remaining'} onClick={() => setAccountMode('remaining')}>Remaining</button>
                    <button type="button" aria-pressed={accountMode() === 'past'} onClick={() => setAccountMode('past')}>Past windows</button>
                  </div>
                </div>

                <Show
                  when={accountMode() === 'remaining'}
                  fallback={
                    <MobilePastWindows
                      entries={acc().windows[0]?.pastTimeline ?? []}
                      windowLabel={acc().windows[0]?.label ?? 'quota'}
                      maxGapMs={g().maxGapMs}
                      color={providerVar(acc().provider)}
                    />
                  }
                >
                  <MobileQuotaChart
                    series={accountSeries()}
                    markers={accountMarkers()}
                    from={accountFrom()}
                    to={g().now}
                    now={g().now}
                    yMax={() => POOL_FULL}
                    yLabel={(v) => `${Math.round(v)}%`}
                    ariaLabel={`${acc().label} remaining quota chart`}
                    height={GRAPHS_TAB_HEIGHT}
                  />
                </Show>
              </section>
            )}
          </Show>

          <Show when={accounts().length > 0}>
            <section class="qg-accounts-section" aria-label="Inspect individual account">
              <div class="section-head">
                <h2 class="section-label">Accounts</h2>
                <span class="secondary">Tap to inspect history &amp; past windows</span>
              </div>
              <div class="card qg-account-list">
                <For each={accounts()}>
                  {(acc) => {
                    const primary = () => acc.windows[0];
                    const latest = () => primary()?.past.at(-1)?.[1] ?? null;
                    const active = () => focusedAccountId() === acc.id;
                    return (
                      <button
                        type="button"
                        class="qg-account-row"
                        classList={{ active: active() }}
                        onClick={() => setFocusedAccountId(active() ? null : acc.id)}
                      >
                        <span class="qg-account-glyph" aria-hidden="true">
                          <ProviderGlyph provider={acc.provider} size="sm" />
                        </span>
                        <span class="qg-account-meta">
                          <strong>{acc.label}</strong>
                          <Show when={acc.plan}><span class="plan">{acc.plan}</span></Show>
                        </span>
                        <span class="qg-account-val">
                          <Show when={primary()}>{(w) => <span class="secondary">{w().label}</span>}</Show>
                          <strong>{quotaPercent(latest())}</strong>
                        </span>
                      </button>
                    );
                  }}
                </For>
              </div>
            </section>
          </Show>
        </div>
      )}
    </Show>
  );
}
