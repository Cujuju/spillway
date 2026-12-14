import { createMemo, createSignal, For, Show } from 'solid-js';
import type { MobilePoolLineGraph, MobileQuotaGraphs } from '@shared/mobileCompanion';
import { providerLabel } from '@shared/trayValues';
import ChevronDown from 'lucide-solid/icons/chevron-down';
import ChevronRight from 'lucide-solid/icons/chevron-right';
import { providerVar } from '@/lib/providers';
import { MobileQuotaChart } from './MobileQuotaChart';
import {
  buildPoolChartSeries,
  drainAxisMax,
  earlyResetMarkersForLines,
  FORECAST_HOUR_CHOICES,
  forecastLengthLabel,
  forecastOptionLabel,
  HOUR_MS,
  POOL_FULL,
} from './quotaGraphData';

type ChartMode = 'remaining' | 'drain';
const CARD_CHART_HEIGHT = 176;

/** Collapsible multi-provider quota graph card for the Dashboard tab. */
export function QuotaGraphCard(props: {
  title: string;
  graphs: MobileQuotaGraphs;
  lines: readonly MobilePoolLineGraph[];
  defaultForecastHours: number;
  collapsed: boolean;
  onToggleCollapse: () => void;
}) {
  const [mode, setMode] = createSignal<ChartMode>('remaining');
  const [pickedForecast, setPickedForecast] = createSignal<number | null>(null);
  const forecastHours = () => pickedForecast() ?? props.defaultForecastHours;

  const series = createMemo(() =>
    buildPoolChartSeries(props.lines, mode(), props.graphs.now, forecastHours(), providerVar, providerLabel),
  );
  const markers = createMemo(() =>
    mode() === 'remaining' ? earlyResetMarkersForLines(props.graphs, props.lines, providerVar) : [],
  );
  const from = () => props.graphs.now - props.graphs.drainLookbackHours * HOUR_MS;
  const to = () => (mode() === 'remaining' ? props.graphs.now + forecastHours() * HOUR_MS : props.graphs.now);

  return (
    <section class="card qg-card" aria-label={props.title}>
      <button
        type="button"
        class="qg-head"
        aria-expanded={!props.collapsed}
        onClick={props.onToggleCollapse}
      >
        <span class="qg-chevron" aria-hidden="true">
          <Show when={props.collapsed} fallback={<ChevronDown size={16} />}><ChevronRight size={16} /></Show>
        </span>
        <strong class="qg-title">{props.title}</strong>
        <Show when={props.collapsed}>
          <span class="qg-collapsed-summary">
            <For each={props.lines}>
              {(line) => (
                <span class="qg-mini-pill">
                  <i class="mqc-dot" style={{ background: providerVar(line.provider) }} />
                  {Math.round(line.remaining)}%
                </span>
              )}
            </For>
          </span>
        </Show>
      </button>

      <Show when={!props.collapsed}>
        <div class="qg-body">
          <div class="qg-controls">
            <div class="qg-seg" role="group" aria-label={`${props.title} metric`}>
              <button type="button" aria-pressed={mode() === 'remaining'} onClick={() => setMode('remaining')}>Remaining</button>
              <button type="button" aria-pressed={mode() === 'drain'} onClick={() => setMode('drain')}>Drain</button>
            </div>
            <Show when={mode() === 'remaining'}>
              <label class="qg-horizon">
                <span class="sr-only">Forecast horizon</span>
                <select
                  aria-label={`${props.title} forecast horizon`}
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

          <MobileQuotaChart
            series={series()}
            markers={markers()}
            from={from()}
            to={to()}
            now={props.graphs.now}
            yMax={mode() === 'remaining' ? () => POOL_FULL : drainAxisMax}
            yLabel={mode() === 'remaining' ? (v) => `${Math.round(v)}%` : (v) => `${v.toFixed(1)}%/h`}
            ariaLabel={`${props.title} ${mode() === 'remaining' ? 'remaining quota' : 'drain rate'} chart`}
            height={CARD_CHART_HEIGHT}
            showProjectedLegend={mode() === 'remaining'}
          />
        </div>
      </Show>
    </section>
  );
}
