/** Percent of a window at full quota. */
const FULL = 100;

/** Bar colour by percent left: red when empty, amber halfway, green when full. Theme colours, so every palette applies. */
const STOPS = [
  { left: 0, tone: 'red' },
  { left: FULL / 2, tone: 'amber' },
  { left: FULL, tone: 'green' },
] as const;
type QuotaTone = (typeof STOPS)[number]['tone'];

/** Percent of the bar's colour that is the quota's; the rest is the theme's background, matching `--quota-fill` in tokens.css. */
export const QUOTA_FILL_SHARE = 83;

/** True when a window has nothing left: the proxy rejected it, or it is fully used. */
export const isExhausted = (usedPercent: number | null, rejected: boolean) => rejected || (usedPercent !== null && usedPercent >= FULL);

/** The theme colours a limit bar blends in OKLCH: `toShare` percent of `to`, the rest `from`. */
export function quotaBlend(usedPercent: number | null, rejected: boolean): { from: QuotaTone; to: QuotaTone; toShare: number } {
  const left = isExhausted(usedPercent, rejected) ? 0 : Math.min(FULL, Math.max(0, FULL - (usedPercent ?? 0)));
  let from: (typeof STOPS)[number] = STOPS[0];
  if (left > from.left) {
    for (const to of STOPS.slice(1)) {
      if (left <= to.left) return { from: from.tone, to: to.tone, toShare: Math.round(((left - from.left) / (to.left - from.left)) * FULL) };
      from = to;
    }
  }
  return { from: from.tone, to: from.tone, toShare: FULL };
}

/** CSS colour for a limit bar, blended linearly between the two stops around its percent left. */
export function quotaColor(usedPercent: number | null, rejected: boolean): string {
  const { from, to, toShare } = quotaBlend(usedPercent, rejected);
  return from === to ? `var(--color-${from})` : `color-mix(in oklch, var(--color-${to}) ${toShare}%, var(--color-${from}))`;
}
