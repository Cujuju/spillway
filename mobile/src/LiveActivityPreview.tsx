import { createSignal, For, onCleanup, Show, Switch, Match } from 'solid-js';
import type { QuotaActivityContent } from '@shared/mobileQuotaActivity';
import { providerLabel } from '@shared/trayValues';
import { ProviderGlyph } from '@/components/ui';
import { quotaColor } from '@/lib/quotaColor';
import icon from '../../src/renderer/public/icon@2x.png';

type Row = QuotaActivityContent['providers'][number];
const FULL = 100;
const CRITICAL = 20;
const REGULAR_ROW_LIMIT = 4;
const MINUTE_MS = 60_000;
const timestamp = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const weekly = (reading: Row['readings'][number]) => reading.label === 'Week';
export function providerTitle(provider: string, label?: string) {
  const name = providerLabel(provider);
  return label && label !== name ? name + ' ' + label : name;
}
export function ActivityMark(props: { provider: string }) {
  return <span class="live-mark" aria-hidden="true"><Switch fallback={<ProviderGlyph provider={props.provider} size="sm" />}>
    <Match when={props.provider === 'antigravity'}><svg viewBox="0 0 24 24"><path fill="#3b82f6" d="M12 2.2L20.5 19.6a1.1 1.1 0 0 1-1.4 1.5L12 18l-7.1 3.1a1.1 1.1 0 0 1-1.4-1.5z" /><path fill="#93c5fd" d="m12 6.8 4.5 9.4-4.5-1.9-4.5 1.9z" /></svg></Match>
    <Match when={props.provider === 'codex'}><svg viewBox="0 0 24 24"><rect width="24" height="24" rx="5.5" fill="#10a37f" /><path d="m8.8 9.7 2 2.3-2 2.3m4.5 0h3.4" fill="none" stroke="white" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" /></svg></Match>
  </Switch></span>;
}
export function Percent(props: { left: number | null; muted?: boolean }) {
  return <b classList={{ critical: !props.muted && props.left !== null && props.left <= CRITICAL }}>{props.left === null ? '—' : Math.round(props.left) + '%'}</b>;
}
export function SolidBar(props: { left: number | null; minimum?: number }) {
  const width = () => props.left === null ? 0 : Math.min(FULL, Math.max(props.left, props.left > 0 ? props.minimum ?? 4 : 0));
  return <span class="live-bar" aria-hidden="true"><i style={{ width: width() + '%', background: quotaColor(FULL - (props.left ?? 0), false) }} /></span>;
}
function GlassBand(props: { reading: Row['readings'][number] }) {
  const left = () => props.reading.remaining;
  const width = () => left() === null ? 0 : Math.min(FULL, Math.max(left()!, left()! > 0 ? 4 : 0));
  const color = () => quotaColor(FULL - (left() ?? 0), false);
  return (
    <div class="live-glass-band">
      <Show when={width() > 0}><div class="live-glass-wash" aria-hidden="true" style={{ width: `${width()}%`, background: color() }} /></Show>
      <span class="live-glass-label">{props.reading.label}</span>
      <Percent left={left()} />
      <div class="live-glass-edge" aria-hidden="true">
        <Show when={width() > 0}><div class="live-glass-fill" style={{ width: `${width()}%`, background: color() }} /></Show>
      </div>
    </div>
  );
}

function Rows(props: { rows: Row[]; hero: boolean; bands: boolean }) {
  return <div class="live-rows" classList={{ hero: props.hero, bands: props.bands }}><For each={props.rows}>{(row) => {
    const provider = () => row.provider ?? row.name.toLowerCase();
    return <div class="live-row">
      <strong class="live-provider"><ActivityMark provider={provider()} />{props.hero && row.provider ? providerTitle(row.provider, row.name) : row.name}</strong>
      <div class="live-readings" classList={{ single: row.readings.length === 1, bands: props.bands }}>
        <For each={row.readings}>{(reading) => (
          <Show when={props.bands} fallback={
            <div class="live-reading">
              <div class="live-line"><span>{reading.label}</span><Percent left={reading.remaining} /></div><SolidBar left={reading.remaining} />
            </div>
          }>
            <GlassBand reading={reading} />
          </Show>
        )}</For>
      </div></div>;
  }}</For></div>;
}
function WeeklyStack(props: { rows: Row[]; minimal?: boolean }) {
  return <div class="live-stack" classList={{ minimal: props.minimal }} data-rows={props.rows.length}
    aria-label={props.minimal ? 'Minimal Dynamic Island' : 'Compact Dynamic Island'}><For each={props.rows} fallback={<span class="live-stack-empty">—</span>}>{(row) => {
      const reading = () => row.readings.find(weekly) ?? row.readings[0];
      return <SolidBar left={reading()?.remaining ?? null} minimum={8} />;
    }}</For></div>;
}
function AppIcon() { return <img class="live-icon" src={icon} alt="" />; }
export function LiveActivityPreview(props: { content: QuotaActivityContent }) {
  const [island, setIsland] = createSignal(false);
  const [now, setNow] = createSignal(Date.now());
  const timer = window.setInterval(() => setNow(Date.now()), MINUTE_MS);
  onCleanup(() => window.clearInterval(timer));
  const rows = () => props.content.providers;
  const bands = () => props.content.style === 'bands';
  const empty = () => island() ? 'No bars selected' : 'Select at least one quota bar to preview on your Lock Screen.';
  return <section class="live-stage" aria-label="Live Activity preview">
    <div class="live-stage-top live-line"><strong>{timestamp.formatToParts(now()).filter((p) => p.type !== 'dayPeriod').map((p) => p.value).join('').trim()}</strong>
      <div class="live-switch" role="group" aria-label="Preview surface"><button aria-pressed={!island()} onClick={() => setIsland(false)}>Lock Screen</button>
        <button aria-pressed={island()} onClick={() => setIsland(true)}>Island</button></div></div>
    <Show when={island()}><div class="live-islands"><div class="live-compact"><AppIcon /><i class="live-lens" /><WeeklyStack rows={rows()} /></div>
      <div class="live-minimal"><WeeklyStack rows={rows()} minimal /></div></div></Show>
    <div class="live-card" classList={{ island: island(), dense: rows().length > REGULAR_ROW_LIMIT }}>
      <Show when={rows().length || island()}><div class="live-head"><span class="live-brand"><AppIcon />Spillway</span>
        <Show when={island()}><i class="live-camera" /></Show><time>{props.content.quotaTime === null ? '—' : timestamp.format(props.content.quotaTime * 1000)}</time></div></Show>
      <Show when={rows().length} fallback={<div class="live-empty">{empty()}</div>}><Rows rows={rows()} hero={!island() && rows().length === 1} bands={bands()} /></Show>
    </div></section>;
}
