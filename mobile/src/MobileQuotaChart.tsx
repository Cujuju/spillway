import { createEffect, createMemo, createSignal, createUniqueId, For, on, onCleanup, onMount, Show } from 'solid-js';
import { panRange, timeTicks, wheelFactor, zoomRange, type TimeRange } from '@/lib/chartZoom';
import { dayTime } from '@/lib/format';
import RotateCcw from 'lucide-solid/icons/rotate-ccw';
import type { SeriesPoint } from '@/lib/poolHistory';
import { decimateSeries, valueAt } from '@/lib/poolWindows';
import type { QuotaMarker, QuotaSeries } from '@/components/QuotaChart';
import { desktop } from './desktop';

const PAD = { left: 40, right: 10, top: 12, bottom: 22 };
const Y_TICKS = 4;
const KEY_STEPS = 96;
const HOVER_DOT_RADIUS = 4;
const DEFAULT_HEIGHT = 186;
const MIN_X_TICK_PX = 54;
const SCRUB_LOCK_PX = 8;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 24;

export interface MobileQuotaChartAbsent {
  id: string;
  label: string;
  color: string;
}

export interface MobileQuotaChartProps {
  series: QuotaSeries[];
  absent?: MobileQuotaChartAbsent[];
  markers?: QuotaMarker[];
  from: number;
  to: number;
  now: number;
  yMax: (peak: number) => number;
  yLabel: (v: number) => string;
  ariaLabel: string;
  height?: number;
  showProjectedLegend?: boolean;
}

function touchDistance(a: Touch, b: Touch): number {
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

/** Touch-native quota chart with docked telemetry bar, horizontal scrub, pinch zoom, and desktop parity. */
export function MobileQuotaChart(props: MobileQuotaChartProps) {
  let host!: HTMLDivElement;
  const [width, setWidth] = createSignal(320);
  const [scrubT, setScrubT] = createSignal<number | null>(null);
  const [zoom, setZoom] = createSignal<{ back: number; ahead: number } | null>(null);
  let scrollLocked = false;
  let lastTap: { at: number; x: number; y: number } | null = null;
  let gesture:
    | { kind: 'pending'; x: number; y: number }
    | { kind: 'scrub' }
    | { kind: 'pinch'; dist: number; midX: number; view: TimeRange }
    | null = null;

  const setLock = (next: boolean) => {
    if (scrollLocked === next) return;
    scrollLocked = next;
    void desktop.scrollLock(next);
  };

  onMount(() => {
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.max(200, entry.contentRect.width));
    });
    ro.observe(host);
    onCleanup(() => {
      ro.disconnect();
      setLock(false);
    });
  });

  const height = () => props.height ?? DEFAULT_HEIGHT;
  const defaultOffsets = createMemo(() => `${props.now - props.from}:${props.to - props.now}`);
  createEffect(on(defaultOffsets, () => setZoom(null), { defer: true }));

  const bounds = createMemo((): TimeRange => ({
    from: Math.min(props.from, ...props.series.map((s) => s.past[0]?.t ?? props.from)),
    to: props.to,
  }));
  const view = createMemo((): TimeRange => {
    const z = zoom();
    if (!z) return { from: props.from, to: props.to };
    return { from: Math.max(bounds().from, props.now - z.back), to: Math.min(bounds().to, props.now + z.ahead) };
  });
  createEffect(() => {
    const t = scrubT();
    if (t !== null && (t < view().from || t > view().to)) setScrubT(null);
  });

  const plotW = () => Math.max(1, width() - PAD.left - PAD.right);
  const plotH = () => Math.max(1, height() - PAD.top - PAD.bottom);
  const span = () => Math.max(1, view().to - view().from);
  const x = (t: number) => PAD.left + ((t - view().from) / span()) * plotW();
  const tAt = (px: number) => view().from + ((px - PAD.left) / plotW()) * span();
  const setView = (next: TimeRange) => setZoom({ back: props.now - next.from, ahead: next.to - props.now });

  const yMax = createMemo(() => {
    const { from, to } = view();
    let peak = 0;
    for (const s of props.series) {
      for (const p of s.past) if (p.t >= from && p.t <= to && p.remaining > peak) peak = p.remaining;
      if (s.future) for (const p of s.future) if (p.t >= from && p.t <= to && p.remaining > peak) peak = p.remaining;
    }
    return Math.max(1, props.yMax(peak));
  });
  const y = (v: number) => PAD.top + plotH() - (Math.min(yMax(), Math.max(0, v)) / yMax()) * plotH();
  const visible = (pts: SeriesPoint[]) => decimateSeries(pts, view().from, view().to, plotW());
  const path = (pts: SeriesPoint[]) => pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.remaining).toFixed(1)}`).join('');
  const area = (pts: SeriesPoint[]) =>
    pts.length ? `${path(pts)}L${x(pts.at(-1)!.t).toFixed(1)},${y(0)}L${x(pts[0]!.t).toFixed(1)},${y(0)}Z` : '';
  const single = () => props.series.length === 1;

  const yTicks = createMemo(() => {
    const max = yMax();
    return Array.from({ length: Y_TICKS + 1 }, (_, i) => (max * i) / Y_TICKS);
  });
  const xTicks = createMemo(() => {
    const raw = timeTicks(view());
    const out: { t: number; label: string }[] = [];
    let lastPx = -Infinity;
    for (const tick of raw) {
      const px = x(tick.t);
      if (px < PAD.left + 8 || px > width() - PAD.right - 8) continue;
      if (px - lastPx < MIN_X_TICK_PX) continue;
      out.push(tick);
      lastPx = px;
    }
    return out;
  });

  const gradientId = `mqc-${createUniqueId()}`;
  const clipId = `mqc-clip-${createUniqueId()}`;

  const valueFor = (s: QuotaSeries, t: number): number | null =>
    valueAt(t <= props.now ? s.past : (s.future ?? []), t);

  const liveReadout = createMemo(() => props.series.map((s) => ({
    s,
    v: valueFor(s, props.now) ?? s.past.at(-1)?.remaining ?? null,
  })));

  const scrubReadout = createMemo(() => {
    const t = scrubT();
    if (t === null) return [];
    return props.series.flatMap((s) => {
      const v = valueFor(s, t);
      return v === null ? [] : [{ s, v }];
    });
  });

  const scrubAtClientX = (clientX: number) => {
    const rect = host.getBoundingClientRect();
    const px = Math.min(width() - PAD.right, Math.max(PAD.left, clientX - rect.left));
    setScrubT(Math.min(view().to, Math.max(view().from, tAt(px))));
  };

  const activeTouchIds = new Set<number>();
  const hostTouches = (e: TouchEvent) =>
    Array.from(e.touches).filter((t) => activeTouchIds.has(t.identifier));

  const onTouchStart = (e: TouchEvent) => {
    for (const t of Array.from(e.changedTouches)) {
      if (t.target instanceof Node && host.contains(t.target)) activeTouchIds.add(t.identifier);
    }
    const touches = hostTouches(e);
    if (touches.length >= 2) {
      const a = touches[0]!;
      const b = touches[1]!;
      gesture = { kind: 'pinch', dist: Math.max(1, touchDistance(a, b)), midX: (a.clientX + b.clientX) / 2, view: view() };
      setScrubT(null);
      setLock(true);
      return;
    }
    if (touches.length === 1) {
      const touch = touches[0]!;
      const nowMs = Date.now();
      if (lastTap && nowMs - lastTap.at <= DOUBLE_TAP_MS
        && Math.hypot(touch.clientX - lastTap.x, touch.clientY - lastTap.y) <= DOUBLE_TAP_PX) {
        lastTap = null;
        setZoom(null);
        setScrubT(null);
        gesture = null;
        setLock(false);
        return;
      }
      lastTap = { at: nowMs, x: touch.clientX, y: touch.clientY };
      gesture = { kind: 'pending', x: touch.clientX, y: touch.clientY };
    }
  };

  const onTouchMove = (e: TouchEvent) => {
    if (!gesture) return;
    const touches = hostTouches(e);
    if (gesture.kind === 'pinch') {
      if (touches.length < 2) {
        gesture = null;
        setLock(false);
        return;
      }
      if (e.cancelable) e.preventDefault();
      const a = touches[0]!;
      const b = touches[1]!;
      const dist = Math.max(1, touchDistance(a, b));
      const midX = (a.clientX + b.clientX) / 2;
      const rect = host.getBoundingClientRect();
      const anchor = gesture.view.from + ((gesture.midX - rect.left - PAD.left) / plotW()) * (gesture.view.to - gesture.view.from);
      const zoomed = zoomRange(gesture.view, anchor, gesture.dist / dist, bounds());
      const msPerPx = (zoomed.to - zoomed.from) / plotW();
      setView(panRange(zoomed, (gesture.midX - midX) * msPerPx, bounds()));
      return;
    }
    if (touches.length !== 1) return;
    const touch = touches[0]!;
    if (gesture.kind === 'pending') {
      const dx = Math.abs(touch.clientX - gesture.x);
      const dy = Math.abs(touch.clientY - gesture.y);
      if (dx < SCRUB_LOCK_PX && dy < SCRUB_LOCK_PX) return;
      if (dy > dx) {
        gesture = null;
        return;
      }
      gesture = { kind: 'scrub' };
      setLock(true);
    }
    if (gesture.kind === 'scrub') {
      if (e.cancelable) e.preventDefault();
      scrubAtClientX(touch.clientX);
    }
  };

  const onTouchEnd = (e: TouchEvent) => {
    for (const t of Array.from(e.changedTouches)) activeTouchIds.delete(t.identifier);
    const touches = hostTouches(e);
    if (touches.length === 0 || (gesture?.kind === 'pinch' && touches.length < 2)) {
      gesture = null;
      setLock(false);
    }
  };

  const onMouseMove = (e: MouseEvent) => {
    if (gesture) return;
    const rect = host.getBoundingClientRect();
    const px = e.clientX - rect.left;
    if (px < PAD.left || px > width() - PAD.right) return setScrubT(null);
    setScrubT(Math.min(view().to, Math.max(view().from, tAt(px))));
  };

  const onWheel = (e: WheelEvent) => {
    if (!e.deltaY && !e.deltaX) return;
    e.preventDefault();
    const rect = host.getBoundingClientRect();
    const msPerPx = span() / plotW();
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) setView(panRange(view(), e.deltaX * msPerPx, bounds()));
    else setView(zoomRange(view(), tAt(e.clientX - rect.left), wheelFactor(e.deltaY), bounds()));
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const dir = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const next = (scrubT() ?? props.now) + (dir * span()) / KEY_STEPS;
    setScrubT(Math.min(view().to, Math.max(view().from, next)));
  };

  const visibleMarkers = createMemo(() => (props.markers ?? []).filter((m) => m.t >= view().from && m.t <= view().to));

  return (
    <div class="mqc">
      <div class="mqc-telemetry" classList={{ scrubbing: scrubT() !== null }}>
        <Show
          when={scrubT() !== null && scrubReadout().length > 0}
          fallback={
            <>
              <div class="mqc-legend">
                <For each={liveReadout()}>
                  {({ s, v }) => (
                    <span class="mqc-chip">
                      <i class="mqc-dot" style={{ background: s.color }} />
                      <span class="mqc-chip-name">{s.label}</span>
                      <Show when={v !== null}><strong>{props.yLabel(v!)}</strong></Show>
                    </span>
                  )}
                </For>
                <For each={props.absent ?? []}>
                  {(item) => (
                    <span class="mqc-chip absent">
                      <i class="mqc-dot hollow" style={{ color: item.color }} />
                      <span class="mqc-chip-name">{item.label}</span>
                    </span>
                  )}
                </For>
                <Show when={props.showProjectedLegend}>
                  <span class="mqc-chip projected">
                    <span class="mqc-dash" aria-hidden="true">- -</span>
                    <span>Projected</span>
                  </span>
                </Show>
              </div>
              <Show when={zoom() !== null}>
                <button type="button" class="mqc-reset" onClick={() => setZoom(null)} aria-label="Reset zoom">
                  <RotateCcw size={12} />Reset
                </button>
              </Show>
            </>
          }
        >
          <div class="mqc-scrub-head">
            <span class="mqc-scrub-time">
              {dayTime(scrubT()!)}
              <Show when={scrubT()! > props.now}><span class="mqc-scrub-tag">Projected</span></Show>
            </span>
            <button type="button" class="mqc-reset" onClick={() => setScrubT(null)}>Done</button>
          </div>
          <div class="mqc-legend">
            <For each={scrubReadout()}>
              {({ s, v }) => (
                <span class="mqc-chip">
                  <i class="mqc-dot" style={{ background: s.color }} />
                  <span class="mqc-chip-name">{s.label}</span>
                  <strong>{props.yLabel(v)}</strong>
                </span>
              )}
            </For>
          </div>
        </Show>
      </div>

      <div
        ref={host}
        class="mqc-plot"
        style={{ height: `${height()}px` }}
        tabindex="0"
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
        onMouseMove={onMouseMove}
        onMouseLeave={() => setScrubT(null)}
        onWheel={onWheel}
        onDblClick={() => setZoom(null)}
        onKeyDown={onKeyDown}
        onBlur={() => setScrubT(null)}
      >
        <svg
          class="mqc-svg"
          width={width()}
          height={height()}
          role="img"
          aria-label={props.ariaLabel}
        >
          <defs>
            <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stop-color={props.series[0]?.color} stop-opacity="0.24" />
              <stop offset="1" stop-color={props.series[0]?.color} stop-opacity="0" />
            </linearGradient>
            <clipPath id={clipId}>
              <rect x={PAD.left} y={0} width={plotW()} height={height()} />
            </clipPath>
          </defs>

          <For each={yTicks()}>
            {(v) => (
              <>
                <line
                  x1={PAD.left}
                  x2={width() - PAD.right}
                  y1={y(v)}
                  y2={y(v)}
                  stroke="var(--color-border)"
                  stroke-dasharray={v ? '2 4' : undefined}
                />
                <text x={PAD.left - 6} y={y(v) + 3.5} text-anchor="end">{props.yLabel(v)}</text>
              </>
            )}
          </For>

          <For each={xTicks()}>
            {(tick) => <text x={x(tick.t)} y={height() - 5} text-anchor="middle">{tick.label}</text>}
          </For>

          <g clip-path={`url(#${clipId})`}>
            <For each={props.series}>
              {(s) => {
                const past = createMemo(() => visible(s.past));
                const future = createMemo(() => (s.future?.length ? visible(s.future) : []));
                return (
                  <>
                    <Show when={single()}><path d={area(past())} fill={`url(#${gradientId})`} /></Show>
                    <path d={path(past())} fill="none" stroke={s.color} stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
                    <Show when={future().length}>
                      <path d={path(future())} fill="none" stroke={s.color} stroke-width="1.6" stroke-dasharray="4 4" opacity="0.78" />
                    </Show>
                  </>
                );
              }}
            </For>

            <For each={visibleMarkers()}>
              {(m) => (
                <>
                  <line x1={x(m.t)} x2={x(m.t)} y1={PAD.top} y2={y(0)} stroke={m.color ?? 'var(--color-accent-light)'} stroke-width="1.2" stroke-dasharray="3 3" />
                  <circle cx={x(m.t)} cy={PAD.top + 4} r="3" fill={m.color ?? 'var(--color-accent-light)'} />
                </>
              )}
            </For>
          </g>

          <Show when={props.now >= view().from && props.now <= view().to}>
            <line x1={x(props.now)} x2={x(props.now)} y1={PAD.top} y2={y(0)} stroke="var(--color-text-muted)" stroke-dasharray="3 3" />
            <text x={x(props.now)} y={PAD.top + 9} text-anchor="middle" class="mqc-now-label">Now</text>
          </Show>

          <Show when={scrubT() !== null}>
            <line x1={x(scrubT()!)} x2={x(scrubT()!)} y1={PAD.top} y2={y(0)} stroke="var(--color-text-secondary)" stroke-width="1.2" />
            <For each={scrubReadout()}>
              {({ s, v }) => <circle cx={x(scrubT()!)} cy={y(v)} r={HOVER_DOT_RADIUS} fill={s.color} stroke="var(--color-surface)" stroke-width="2" />}
            </For>
          </Show>
        </svg>
      </div>
    </div>
  );
}
