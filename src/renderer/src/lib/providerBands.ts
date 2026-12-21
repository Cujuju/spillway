import type { Credential, LimitWindow } from '@shared/types';
import { lengthLineId, scopedLineId } from './poolWindows';

/** Selection id for every provider at once. */
export const ALL_PROVIDERS = 'all';

/** An account's windows, one band line each: account-wide by length (shortest first, unknown lengths last), then scoped in reported order. */
export function bandLines(windows: readonly LimitWindow[]): LimitWindow[] {
  const wide = windows.filter((w) => !w.scoped).sort((a, b) => (a.durationMs ?? Infinity) - (b.durationMs ?? Infinity));
  return [...wide, ...windows.filter((w) => w.scoped)];
}

/** The email beside the label, or null when the label already says it (the address or its domain). */
export function bandEmail(c: Pick<Credential, 'email' | 'label'>): string | null {
  const email = c.email;
  if (!email || email === c.label || email.endsWith(`@${c.label}`)) return null;
  return email;
}

const LABEL_SEPARATOR = ' · ';
/** Short names for window lines; others show in full and truncate. */
const SHORT_WINDOW_LABELS: Record<string, string> = { '5-hour': '5h', Weekly: 'Wk', Daily: 'Day', Monthly: 'Mo' };
export const shortWindowLabel = (label: string) => SHORT_WINDOW_LABELS[label] ?? label;
/** A line's label with each part shortened: "Weekly · Fable" reads "Wk · Fable". */
export const lineLabel = (label: string) => label.split(LABEL_SEPARATOR).map(shortWindowLabel).join(LABEL_SEPARATOR);

/** Chart and pool line id for a window, or null when no chart series represents it. */
export const windowLineId = (w: LimitWindow): string | null =>
  w.scoped ? scopedLineId(w.key) : w.durationMs !== null ? lengthLineId(String(w.durationMs)) : null;
