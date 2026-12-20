import Lock from 'lucide-solid/icons/lock';
import { Show } from 'solid-js';
import { windowPace, type WindowPace } from '@shared/pace';
import type { LimitWindow } from '@shared/types';
import { shownPercent } from '@shared/trayValues';
import { compactDuration, dateTime, pct, quotaPercent } from '../lib/format';
import type { AccountForecast } from '../lib/forecast';
import { shortWindowLabel, type BandSlot } from '../lib/providerBands';
import { isExhausted, quotaColor } from '../lib/quotaColor';
import { now, settings } from '../store';
import { HoverTip } from './ChartTip';

/** Bar width at 100% shown. */
const BAR_FULL = 100;
/** Text colour per pace; a window forecast to run out before reset is red whatever its pace. */
const PACE_TONE = { over: 'amber', on: 'muted', under: 'green' } as const;
const RUNS_OUT_TONE = 'red';

export interface WindowReading {
  window: LimitWindow;
  /** Longer spent window that caps this one; the bar then reads empty. */
  cappedBy: LimitWindow | null;
  /** From the provider's pool projection, so rows and the chart agree. */
  forecast: AccountForecast | null;
}

/** Percent used, treating a capped window as spent. */
const usedOf = (r: WindowReading) => (r.cappedBy ? BAR_FULL : r.window.usedPercent);
const spentOf = (r: WindowReading) => isExhausted(usedOf(r), r.window.status === 'rejected' || !!r.cappedBy);
const paceOf = (r: WindowReading, at: number) => (r.cappedBy ? null : windowPace(r.window, at));

/** One window's cells in a band row: bar, percent, pace, reset, then forecast or lockout. They sit on the grid's `s<slot>-*` columns. */
export function BandWindow(props: { reading: WindowReading; slot: BandSlot; line: 1 | 2; headLabel: string | null }) {
  const r = () => props.reading;
  const w = () => r().window;
  const unit = () => settings().trayIcons.value;
  const used = () => usedOf(r());
  const shown = () => shownPercent(used(), unit());
  const at = (usedPercent: number) => Math.min(BAR_FULL, shownPercent(usedPercent, unit()) ?? 0);
  const spent = () => spentOf(r());
  const pace = () => paceOf(r(), now());
  const tipRows = () => {
    const p = pace();
    return [
      { label: 'Used', value: quotaPercent(used()) },
      { label: 'Left', value: quotaPercent(shownPercent(used(), 'remaining')) },
      ...(r().cappedBy ? [{ label: 'Capped by', value: r().cappedBy!.label }] : []),
      { label: 'Resets', value: w().resetsAt ? dateTime(w().resetsAt!) : 'No reset pending' },
      ...(p ? [{ label: 'Pace', value: p.state === 'on' ? 'On pace' : `${Math.round(Math.abs(p.deltaPercent))} ${p.state}` }] : []),
    ];
  };
  return (
    <span class={`band-window slot-${props.slot} line-${props.line}`} classList={{ empty: used() === null, spent: spent() }}>
      <HoverTip title={w().label} rows={tipRows()} layout="contents">
        <span class="w-cell w-meter">
          {/* Named in the column head; shown when this window is not the one the head names, and always when stacked. */}
          <span class="w-label" classList={{ 'off-head': w().label !== props.headLabel }}>{shortWindowLabel(w().label)}</span>
          <span class="limit-bar" style={{ '--quota-color': quotaColor(used(), spent()) }}>
            <span class="limit-fill" style={{ width: `${Math.min(BAR_FULL, shown() ?? 0)}%` }} />
            <Show when={used() !== null && r().forecast}>
              {(f) => {
                const from = () => Math.min(at(used()!), at(f().endsAtPercent));
                const to = () => Math.max(at(used()!), at(f().endsAtPercent));
                return <span class="pace-forecast" classList={{ used: unit() === 'used' }} style={{ left: `${from()}%`, width: `${to() - from()}%` }} />;
              }}
            </Show>
            <Show when={pace()}>{(p) => <span class="pace-tick" style={{ left: `${at(p().elapsedPercent)}%` }} />}</Show>
          </span>
        </span>
      </HoverTip>
      <span class="w-cell w-pct">{quotaPercent(shown())}</span>
      <span class="w-cell w-pace"><Show when={pace()}>{(p) => <PaceMark pace={p()} runsOut={r().forecast?.runsOutAt != null} />}</Show></span>
      <span class="w-cell w-reset"><ResetIn at={w().resetsAt} /></span>
      <span class="w-cell w-end">
        <Show when={!spent() && r().forecast}>{(f) => <Forecast forecast={f()} resetsAt={w().resetsAt} />}</Show>
      </span>
    </span>
  );
}

/** Time to a reset, or a dash when none is pending; the tooltip gives the date. */
export function ResetIn(props: { at: string | number | null }) {
  const ms = () => (typeof props.at === 'string' ? Date.parse(props.at) : props.at);
  return (
    <Show when={ms()} fallback={<span class="dim">—</span>}>
      {(at) => (
        <HoverTip title="Resets" rows={[{ label: 'At', value: dateTime(at()) }, { label: 'In', value: compactDuration(at() - now()) }]}>
          <span class="reset-in">{compactDuration(at() - now())}</span>
        </HoverTip>
      )}
    </Show>
  );
}

/** Signed gap to even pace in points; "On" inside the band. */
export function PaceMark(props: { pace: WindowPace; runsOut: boolean }) {
  const gap = () => Math.round(Math.abs(props.pace.deltaPercent));
  const tone = () => (props.runsOut ? RUNS_OUT_TONE : PACE_TONE[props.pace.state]);
  const title = () => (props.pace.state === 'on' ? 'On pace' : `${gap()} points ${props.pace.state} pace`);
  const rows = () => [
    { label: 'Used', value: `${Math.round(props.pace.elapsedPercent + props.pace.deltaPercent)}%` },
    { label: 'Time passed', value: `${Math.round(props.pace.elapsedPercent)}%` },
  ];
  return (
    <HoverTip title={title()} rows={rows()}>
      <span class={`pace-mark ${tone()}`}>
        {props.pace.state === 'over' ? `▲${gap()}` : props.pace.state === 'under' ? `▼${gap()}` : 'On'}
      </span>
    </HoverTip>
  );
}

/** Where the window ends at the forecast rate, or, when it runs out first, the time locked out before its reset. */
export function Forecast(props: { forecast: AccountForecast; resetsAt: string | null }) {
  const unit = () => settings().trayIcons.value;
  const endsAt = () => `${pct(shownPercent(props.forecast.endsAtPercent, unit()) ?? 0)} ${unit() === 'remaining' ? 'left' : 'used'}`;
  /** Time between running out and the reset; runsOutAt is only set before a known reset. */
  const deficit = (out: number) => (props.resetsAt ? compactDuration(Date.parse(props.resetsAt) - out) : null);
  const title = () => {
    const out = props.forecast.runsOutAt;
    if (out === null) return `Ends near ${endsAt()}`;
    return deficit(out) ? `Locked out ${deficit(out)} before reset` : 'Runs out';
  };
  const rows = () => {
    const out = props.forecast.runsOutAt;
    const reset = props.resetsAt ? [{ label: 'Resets', value: dateTime(props.resetsAt) }] : [];
    if (out === null) return reset;
    return [{ label: 'Runs out', value: dateTime(out) }, { label: 'Runs out in', value: compactDuration(out - now()) }, ...reset];
  };
  return (
    <HoverTip title={title()} rows={rows()}>
      <Show when={props.forecast.runsOutAt} fallback={<span class="forecast-end">~{endsAt()}</span>}>
        {(out) => (
          <span class="lock-pill">
            <Lock size="1em" role="img" aria-label="Locked out before reset for" />
            {/* A window not yet started has no reset to measure against; show when it runs out instead. */}
            {deficit(out()) ?? `in ${compactDuration(out() - now())}`}
          </span>
        )}
      </Show>
    </HoverTip>
  );
}

/** A window compactly inline, for the status column: name, percent, then pace and forecast, or its reset once spent. */
export function InlineWindow(props: { reading: WindowReading; name: string }) {
  const r = () => props.reading;
  const shown = () => shownPercent(usedOf(r()), settings().trayIcons.value);
  const pace = () => paceOf(r(), now());
  return (
    <span class="inline-window" classList={{ spent: spentOf(r()) }}>
      <span class="inline-name">{props.name}</span>
      <strong class="w-pct">{quotaPercent(shown())}</strong>
      <Show when={spentOf(r())} fallback={
        <>
          <Show when={pace()}>{(p) => <PaceMark pace={p()} runsOut={r().forecast?.runsOutAt != null} />}</Show>
          <Show when={r().forecast}>{(f) => <span class="inline-forecast"><Forecast forecast={f()} resetsAt={r().window.resetsAt} /></span>}</Show>
        </>
      }>
        <span class="inline-reset">· <ResetIn at={r().window.resetsAt} /></span>
      </Show>
    </span>
  );
}
