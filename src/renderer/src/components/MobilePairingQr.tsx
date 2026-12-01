import { createMemo } from 'solid-js';
import { encode } from 'uqr';
import { mobilePairingUrl } from '@shared/mobileCompanion';

const QUIET_ZONE_MODULES = 4;

export function MobilePairingQr(props: { code: string }) {
  const qr = createMemo(() => encode(mobilePairingUrl(props.code), { border: QUIET_ZONE_MODULES, ecc: 'M' }));
  const path = () => qr().data.flatMap((row, y) => row.map((dark, x) => dark ? `M${x} ${y}h1v1h-1z` : '')).join('');
  return (
    <svg class="mobile-pairing-qr" viewBox={`0 0 ${qr().size} ${qr().size}`} role="img" aria-label="Spillway pairing QR code" shape-rendering="crispEdges">
      <rect width={qr().size} height={qr().size} fill="white" />
      <path d={path()} fill="black" />
    </svg>
  );
}
