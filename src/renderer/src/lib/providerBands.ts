import type { Credential, LimitWindow } from '@shared/types';
import { exhaustedBlocker, isWindowExhausted } from '@shared/usageWindows';
import { lengthLineId, scopedLineId } from './poolWindows';

/** Selection id for every provider at once. */
export const ALL_PROVIDERS = 'all';

/** Band columns: the shorter account-wide window, then the longer one. */
export type BandSlot = 0 | 1;

export interface BandWindows {
  /** Account-wide windows by column; null leaves the column empty. */
  slots: [LimitWindow | null, LimitWindow | null];
  /** Scoped windows, then account-wide windows that fit no column; listed in the status column. */
  extra: LimitWindow[];
}

/** Splits an account's windows into the two columns: shortest account-wide first, longest second; a lone window takes the column matching its length. */
export function bandWindows(windows: readonly LimitWindow[], shortMs: number | null): BandWindows {
  const wide = windows.filter((w) => !w.scoped).sort((a, b) => (a.durationMs ?? Infinity) - (b.durationMs ?? Infinity));
  const scoped = windows.filter((w) => w.scoped);
  if (wide.length === 0) return { slots: [null, null], extra: scoped };
  if (wide.length === 1) {
    const only = wide[0]!;
    const short = shortMs !== null && only.durationMs === shortMs;
    return { slots: short ? [only, null] : [null, only], extra: scoped };
  }
  return { slots: [wide[0]!, wide.at(-1)!], extra: [...scoped, ...wide.slice(1, -1)] };
}

/** Every account-wide window is spent or capped by a spent longer one, so the account takes no traffic. */
export function isDepleted(c: Credential): boolean {
  const wide = c.windows.filter((w) => !w.scoped);
  return wide.length > 0 && wide.every((w) => isWindowExhausted(w) || exhaustedBlocker(w, c.windows) !== null);
}

/** When a depleted account is usable again: the latest reset among its spent windows; null when one has none. */
export function depletedUntil(c: Credential): number | null {
  const spent = c.windows.filter((w) => !w.scoped && isWindowExhausted(w));
  if (spent.some((w) => !w.resetsAt)) return null;
  return spent.length ? Math.max(...spent.map((w) => Date.parse(w.resetsAt!))) : null;
}

/** The email beside the label, or null when the label already says it (the address or its domain). */
export function bandEmail(c: Pick<Credential, 'email' | 'label'>): string | null {
  const email = c.email;
  if (!email || email === c.label || email.endsWith(`@${c.label}`)) return null;
  return email;
}

const SCOPE_SEPARATOR = ' · ';
/** A scoped window's own name: "Weekly · Fable" reads "Fable" in the status column. */
export function scopeName(label: string): string {
  const at = label.lastIndexOf(SCOPE_SEPARATOR);
  return at >= 0 ? label.slice(at + SCOPE_SEPARATOR.length) : label;
}

/** Short names for the stacked window lines; others show in full and truncate. */
const SHORT_WINDOW_LABELS: Record<string, string> = { '5-hour': '5h', Weekly: 'Wk', Daily: 'Day', Monthly: 'Mo' };
export const shortWindowLabel = (label: string) => SHORT_WINDOW_LABELS[label] ?? label;

/** Chart line id for an extra window in the status column, or null when no chart series represents it. */
export const extraLineId = (w: LimitWindow): string | null =>
  w.scoped ? scopedLineId(w.key) : w.durationMs !== null ? lengthLineId(String(w.durationMs)) : null;
