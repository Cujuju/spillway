import { createMemo } from 'solid-js';
import { encode } from 'uqr';

const QUIET_ZONE_MODULES = 4;

export function QrImage(props: { value: string; label: string }) {
  const qr = createMemo(() => encode(props.value, { border: QUIET_ZONE_MODULES, ecc: 'M' }));
  const path = () => qr().data.flatMap((row, y) => row.map((dark, x) => dark ? `M${x} ${y}h1v1h-1z` : '')).join('');
  return (
    <svg class="qr-image" viewBox={`0 0 ${qr().size} ${qr().size}`} role="img" aria-label={props.label} shape-rendering="crispEdges">
      <rect width={qr().size} height={qr().size} fill="white" />
      <path d={path()} fill="black" />
    </svg>
  );
}
