import { dateTimeFormat, formatDate, numberFormat } from '@shared/timeFormat';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "2d 7h", "3h 12m", "45m", "now" — the two largest units, like Theo's "back in 2d 7h". */
export function compactDuration(ms: number): string {
  if (ms <= MINUTE) return 'now';
  const d = Math.floor(ms / DAY);
  const h = Math.floor((ms % DAY) / HOUR);
  const m = Math.floor((ms % HOUR) / MINUTE);
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

/** Elapsed time as "3h 12m ago", or "just now" where compactDuration says "now". */
export function timeAgo(ms: number): string {
  const d = compactDuration(ms);
  return d === 'now' ? 'just now' : `${d} ago`;
}

export function dayTime(t: number): string {
  return formatDate(dateTimeFormat({ weekday: 'short', hour: 'numeric', minute: '2-digit' }), new Date(t));
}

/** Local time of day, "3:36 PM". */
export function clockTime(t: number): string {
  return formatDate(dateTimeFormat({ hour: 'numeric', minute: '2-digit' }), new Date(t));
}

/** "Sat, Oct 25" for a local YYYY-MM-DD day key. */
export function dayLabel(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return formatDate(dateTimeFormat({ weekday: 'short', month: 'short', day: 'numeric' }), new Date(y!, m! - 1, d!));
}

export function dateTime(at: string | number): string {
  return formatDate(dateTimeFormat({ month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }), new Date(at));
}

export function pct(value: number, digits = 0): string {
  return `${value.toFixed(digits)}%`;
}

/** Dashboard quota figures: 3 significant digits, truncated so a sliver never reads 0 and a near-full window never reads 100. */
const QUOTA_SIGNIFICANT_DIGITS = 3;
const quotaFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: QUOTA_SIGNIFICANT_DIGITS, roundingMode: 'trunc' });
/** Doubles hold ~15.9 digits; arithmetic noise sits in the last few, so 12 drops it (56.99999999999999 → 57) before truncating. */
const FLOAT_NOISE_FREE_DIGITS = 12;
export function quotaPercent(value: number | null): string {
  return value === null ? '—' : `${quotaFormat.format(Number(value.toPrecision(FLOAT_NOISE_FREE_DIGITS)))}%`;
}

/** Below the smallest shown step, "<$0.01"; to the cent (or `digits`) under $1,000; whole dollars above. */
const WHOLE_DOLLARS_FROM = 1000;
const CENT_DIGITS = 2;
const MAX_INTL_FRACTION_DIGITS = 100;
export function usd(v: number, digits = CENT_DIGITS): string {
  const step = 10 ** -digits;
  const belowStep = v > 0 && v < step;
  const fraction = !belowStep && v >= WHOLE_DOLLARS_FROM ? 0 : digits;
  // Share keys for digits Intl rounds down and let Intl reject out-of-range values.
  const formatDigits = fraction >= 0 && fraction <= MAX_INTL_FRACTION_DIGITS ? Math.floor(fraction) : fraction;
  const format = numberFormat({
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: formatDigits,
    minimumFractionDigits: belowStep ? undefined : formatDigits,
  });
  return belowStep ? `<${format.format(step)}` : format.format(v);
}

const MS_PER_SECOND = 1000;
/** Below this, show milliseconds; above, seconds with one decimal. */
const SHOW_SECONDS_FROM_MS = 1000;
/** "840 ms", "15.2 s"; "—" when not measured. */
export function msDuration(ms: number | null): string {
  if (ms === null) return '—';
  return ms < SHOW_SECONDS_FROM_MS ? `${Math.round(ms)} ms` : `${(ms / MS_PER_SECOND).toFixed(1)} s`;
}

const WHOLE_TOKENS_PER_SECOND_FROM = 100;
export function tokPerSec(tps: number | null): string {
  if (tps === null || !Number.isFinite(tps) || tps <= 0) return '—';
  return `${tps >= WHOLE_TOKENS_PER_SECOND_FROM ? Math.round(tps) : tps.toFixed(1)} tok/s`;
}

/** Full counts for table cells and tooltip descriptions, sharing the app locale formatter. */
export function exactCount(value: number): string {
  return numberFormat().format(value);
}

/** "1.2M", "34K", "980" for token counts. */
export function compactNumber(v: number): string {
  return numberFormat({ notation: 'compact', maximumFractionDigits: 1 }).format(v);
}

const KIB = 1024;
const MIB = KIB * KIB;
const GIB = MIB * KIB;
/** Stored sizes: KiB below a mebibyte, so small stores never read as 0 MiB. */
export function byteSize(bytes: number): string {
  const [value, unit] = bytes < MIB ? [bytes / KIB, 'KiB'] : bytes < GIB ? [bytes / MIB, 'MiB'] : [bytes / GIB, 'GiB'];
  return `${numberFormat({ maximumFractionDigits: 1 }).format(value)} ${unit}`;
}
