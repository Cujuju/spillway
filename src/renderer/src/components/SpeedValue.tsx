import { Show } from 'solid-js';
import { STREAM_SPEED_HELP } from '@shared/decodeSpeed';
import { tokPerSec } from '../lib/format';
import { appLocale } from '@shared/timeFormat';
import type { PooledSpeed, RequestSpeed } from '../lib/streamSpeed';

const ESTIMATED_TITLE = 'Estimated from legacy proxy timing (no output timing reported).';

/** Stream speed with its basis: measured plainly, estimates marked ≈, unmeasured streams explain why. */
export function SpeedValue(props: { speed: RequestSpeed | PooledSpeed }) {
  const reason = () => ('reason' in props.speed ? props.speed.reason : null);
  return (
    <Show when={props.speed.value !== null} fallback={<span class="muted" title={reason() ?? STREAM_SPEED_HELP}>—</span>}>
      <Show when={props.speed.basis === 'estimated'} fallback={<span title={STREAM_SPEED_HELP}>{tokPerSec(props.speed.value)}</span>}>
        <span class="muted" title={ESTIMATED_TITLE}>≈{tokPerSec(props.speed.value)}</span>
      </Show>
    </Show>
  );
}

/** Sample counts behind a pooled speed: measured streams, plus legacy estimates left out of it. */
export const speedSamplesText = (s: PooledSpeed) => {
  const parts = [];
  if (s.measured) parts.push(`${s.measured.toLocaleString(appLocale())} measured`);
  if (s.estimated) parts.push(`${s.estimated.toLocaleString(appLocale())} estimated${s.basis === 'measured' ? ' (not pooled)' : ''}`);
  return parts.length ? parts.join(' · ') : 'no samples';
};
