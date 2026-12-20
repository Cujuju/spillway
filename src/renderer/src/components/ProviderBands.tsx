import { For, Index, Show } from 'solid-js';
import { accountState } from '@shared/accountState';
import type { Credential } from '@shared/types';
import { providerLabel } from '@shared/trayValues';
import { appLocale } from '@shared/timeFormat';
import type { EarlyReset } from '@shared/usageWindows';
import type { AccountForecast } from '../lib/forecast';
import { compactDuration, quotaPercent } from '../lib/format';
import { lengthLineId, type WindowChoice } from '../lib/poolWindows';
import { providerVar } from '../lib/providers';
import { now, settings } from '../store';
import { accountRows, BandRow, pickRow, RowActions, type Notify, type RowProps } from './BandRow';
import { HoverTip } from './ChartTip';
import type { ProviderPool } from './poolModel';
import { ProviderGlyph } from './ui';

const HOUR_MS = 3_600_000;
/** Drain rates read to a tenth of a percent per hour. */
const RATE_DIGITS = 1;
/** Fewest window lengths that fill both columns. */
const SPLIT_LENGTHS = 2;

export interface BandsProps {
  pools: ProviderPool[];
  /** A provider's accounts after search and sort; an empty list hides its band. */
  rowsOf: (provider: string) => Credential[];
  /** Window lengths across providers, shortest first; the column heads and chart lines. */
  lengths: WindowChoice[];
  /** True when several providers are present, so clicking a provider filters the chart. */
  canFilter: boolean;
  selected: string | null;
  chosenLine: string | null;
  focusedId: string | null;
  canChart: (c: Credential) => boolean;
  onProvider: (id: string) => void;
  onAccount: (c: Credential) => void;
  onLine: (id: string, provider?: string) => void;
  forecastOf: (c: Credential, key: string) => AccountForecast | null;
  earlyResetOf: (c: Credential, key: string) => EarlyReset | null;
  onNotice: Notify;
}

/** One glass band per metered provider on a shared column grid, then a slim strip per API key. */
export function ProviderBands(props: BandsProps) {
  const split = () => props.lengths.length >= SPLIT_LENGTHS;
  /** Column heads: the shortest length, then the longest; one length fills the second column only. */
  const heads = (): [WindowChoice | null, WindowChoice | null] => [split() ? props.lengths[0]! : null, props.lengths.at(-1) ?? null];
  const shortMs = () => (split() ? Number(props.lengths[0]!.value) : null);
  const metered = () => props.pools.filter((p) => !p.keysOnly() && props.rowsOf(p.id).length > 0);
  const keyed = () => props.pools.filter((p) => p.keysOnly());
  const rowProps = (c: Credential) => ({
    credential: c,
    selected: props.focusedId === c.id,
    onSelect: props.canChart(c) ? () => props.onAccount(c) : undefined,
    forecastOf: (key: string) => props.forecastOf(c, key),
    earlyResetOf: (key: string) => props.earlyResetOf(c, key),
    onLine: (id: string) => props.onLine(id, c.provider),
    onNotice: props.onNotice,
  });

  return (
    <div class="bands-scope">
      <div class="provider-bands" classList={{ 'one-length': !split() }}>
        <div class="band-head">
          <span class="h-prov">Provider<span class="wide-only"> / pool</span></span>
          <span class="h-acct">Account</span>
          <span class="h-wins">
            <Index each={heads()}>
              {(h, i) => (
                <Show when={h()}>
                  {(len) => (
                    <button type="button" class={`h-win slot-${i}`} aria-pressed={props.chosenLine === lengthLineId(len().value)}
                      aria-label={`Chart the ${len().label} window`} onClick={() => props.onLine(lengthLineId(len().value))}>
                      {len().label}
                    </button>
                  )}
                </Show>
              )}
            </Index>
          </span>
          <span class="h-reset">Resets</span>
          <span class="h-end">Lockout</span>
          <span class="h-scoped">Scoped<span class="wide-only"> / status</span></span>
        </div>
        <For each={metered()}>
          {(p) => (
            <div class="provider-band" classList={{ active: props.selected === p.id }} style={{ '--wash-source': providerVar(p.id) }}>
              <For each={props.rowsOf(p.id)}>
                {(c, i) => (
                  <BandRow {...rowProps(c)} heads={[heads()[0]?.label ?? null, heads()[1]?.label ?? null]} shortMs={shortMs()}
                    provider={i() === 0 ? <ProviderCell pool={p} chosenLine={props.chosenLine} active={props.selected === p.id} canFilter={props.canFilter} onSelect={() => props.onProvider(p.id)} /> : undefined} />
                )}
              </For>
            </div>
          )}
        </For>
        <For each={keyed()}>
          {(p) => (
            <For each={props.rowsOf(p.id)}>
              {(c) => <KeyStrip {...rowProps(c)} active={props.selected === p.id} onProvider={() => props.onProvider(p.id)} />}
            </For>
          )}
        </For>
      </div>
    </div>
  );
}

/** Provider name, plans, pool left and drain in the chart's window; filters the page to the provider. */
function ProviderCell(props: { pool: ProviderPool; chosenLine: string | null; active: boolean; canFilter: boolean; onSelect: () => void }) {
  const p = () => props.pool;
  /** The charted window, else the provider's longest account-wide one. */
  const line = () => p().lines().find((l) => l.id === props.chosenLine) ?? p().lines().filter((l) => !l.scoped).at(-1);
  const left = () => line()?.model.summary()?.remaining ?? null;
  const rate = () => line()?.model.rate() ?? null;
  const plans = () => p().lines()[0]?.model.plans() ?? '';
  /** Pool left and drain rate, as far as known. */
  const figures = () => [
    ...(left() !== null ? [`${quotaPercent(left())} left`] : []),
    ...(rate() !== null ? [`~${rate()!.toFixed(RATE_DIGITS)}%/h`] : []),
  ].join(' · ');
  const rows = () => [
    { label: 'Accounts', value: p().count().toLocaleString(appLocale()) },
    ...(plans() ? [{ label: 'Plans', value: plans() }] : []),
    ...(line() ? [{ label: 'Window', value: line()!.label() }, { label: 'Pool left', value: quotaPercent(left()) }] : []),
    ...(rate() !== null ? [
      { label: 'Rate', value: `~${rate()!.toFixed(RATE_DIGITS)}%/h` },
      { label: 'Lookback', value: compactDuration(settings().dashboard.drainLookbackHours * HOUR_MS) },
    ] : []),
  ];
  return (
    <HoverTip title={providerLabel(p().id)} rows={rows()} note={props.canFilter ? 'Click to show only this provider\'s charts.' : undefined} layout="contents">
      <button type="button" class="band-prov" data-provider={p().id} aria-pressed={props.active} onClick={() => props.onSelect()}>
        <ProviderGlyph provider={p().id} />
        <span class="band-prov-name">{providerLabel(p().id)}</span>
        <Show when={p().count() > 1}><span class="count">{p().count()}</span></Show>
        {/* Plans hide when narrow, so they carry their own separator. */}
        <span class="band-prov-sub">
          <Show when={plans()}><span class="band-plans">{plans()}<Show when={figures()}> · </Show></span></Show>
          {figures()}
        </span>
      </button>
    </HoverTip>
  );
}

/** An API key's slim strip: keys report no quota, only request counts. */
function KeyStrip(props: RowProps & { active: boolean; onProvider: () => void }) {
  const c = () => props.credential;
  const key = () => c().apiKey;
  return (
    <div class="band-strip" classList={{ active: props.active, selected: props.selected, pickable: !!props.onSelect }}
      style={{ '--wash-source': providerVar(c().provider) }} onClick={(e) => pickRow(props.onSelect, e)}>
      <button type="button" class="band-strip-prov" data-provider={c().provider} aria-pressed={props.active} onClick={() => props.onProvider()}>
        <ProviderGlyph provider={c().provider} />
        <strong>{providerLabel(c().provider)}</strong>
      </button>
      <HoverTip title={c().label} rows={accountRows(c(), now())}>
        <span class="band-strip-label truncate selectable">· {c().label}</span>
      </HoverTip>
      <span class="badge compact">API key</span>
      <Show when={accountState(c(), now()) === 'next-pick'}><span class="badge compact green">Next pick</span></Show>
      <span class="spacer" />
      <Show when={key()}>
        {(k) => (
          <HoverTip title="Requests since proxy start" rows={[{ label: 'Succeeded', value: k().success.toLocaleString(appLocale()) }, { label: 'Failed', value: k().failed.toLocaleString(appLocale()) }]}>
            <span class="band-strip-counts">{k().success} succeeded · {k().failed} failed · No quota reported</span>
          </HoverTip>
        )}
      </Show>
      <RowActions credential={c()} selected={props.selected} onSelect={props.onSelect} onNotice={props.onNotice} />
    </div>
  );
}
