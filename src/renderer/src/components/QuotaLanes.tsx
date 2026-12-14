import { createMemo, createSignal, For, onMount } from 'solid-js';
import { clockTime } from '../lib/format';
import type { PoolEvents } from '../lib/poolEvents';
import { layoutLane } from '../lib/quotaLanes';

/** One line of chart text with room above and below (px). */
const LANE_HEIGHT = 16;
/** Space between lanes (px). */
const LANE_GAP = 4;
/** Space between the plot's 0% line and the first lane, so lanes never touch the data (px). */
const LANE_TOP = 8;
const LANE_RADIUS = 3;
/** Label weight; text measuring uses the same one. */
const LABEL_WEIGHT = 600;

export interface QuotaLane extends PoolEvents {
  id: string;
  color: string;
}

/** Height the lanes take under the plot. */
export const laneBandHeight = (count: number) => (count ? LANE_TOP + count * LANE_HEIGHT + (count - 1) * LANE_GAP : 0);

let measureContext: CanvasRenderingContext2D | null | undefined;
/** Rendered width of `text` in a CSS `font`; Infinity until a font is known, so nothing is placed unmeasured. */
function textWidth(font: string, text: string): number {
  measureContext ??= document.createElement('canvas').getContext('2d');
  if (!font || !measureContext) return Infinity;
  measureContext.font = font;
  return measureContext.measureText(text).width;
}

/** A lane per provider under a quota chart: a block per window, red while empty, with reset and run-out times. */
export function QuotaLanes(props: { lanes: QuotaLane[]; from: number; to: number; now: number; x: (t: number) => number; top: number }) {
  let group!: SVGGElement;
  const [font, setFont] = createSignal('');
  onMount(() => {
    const style = getComputedStyle(group);
    setFont(`${LABEL_WEIGHT} ${style.getPropertyValue('--text-xs').trim()} ${style.getPropertyValue('--font-text').trim()}`);
  });
  return (
    <g ref={group}>
      <For each={props.lanes}>
        {(lane, i) => {
          const y = () => props.top + LANE_TOP + i() * (LANE_HEIGHT + LANE_GAP);
          const layout = createMemo(() => layoutLane(lane, {
            from: props.from, to: props.to, now: props.now, x: props.x, time: clockTime, textWidth: (s) => textWidth(font(), s),
          }));
          return (
            <g color={lane.color}>
              <For each={layout().blocks}>
                {(b) => <rect class="quota-lane-block" classList={{ projected: b.projected }} x={b.x} y={y()} width={b.w} height={LANE_HEIGHT} rx={LANE_RADIUS} />}
              </For>
              <For each={layout().empty}>
                {(b) => <rect class="quota-lane-empty" classList={{ projected: b.projected }} x={b.x} y={y()} width={b.w} height={LANE_HEIGHT} rx={LANE_RADIUS} />}
              </For>
              <For each={layout().labels}>
                {(l) => (
                  <text class="quota-lane-label" classList={{ empty: l.kind === 'empty' }} x={l.x} y={y() + LANE_HEIGHT / 2}
                    text-anchor={l.anchor} dominant-baseline="central" font-weight={LABEL_WEIGHT}>{l.text}</text>
                )}
              </For>
            </g>
          );
        }}
      </For>
    </g>
  );
}
