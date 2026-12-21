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

/** What `bandSlots` needs of a provider pool line. */
export interface PoolLineRef {
  id: string;
  scoped: boolean;
  /** Window length of an account-wide line; null for scoped lines. */
  lengthMs: number | null;
}

/** One band line: the account's window, the provider's pool line, or both on the same line. */
export type BandSlot<P extends PoolLineRef> = { window: LimitWindow; pool: P | null } | { window: null; pool: P };

/**
 * An account's windows and its provider's pool lines, each once, a pool line beside its window.
 * Order follows `bandLines`; a missing pool line goes by length, or after scoped lines.
 */
export function bandSlots<P extends PoolLineRef>(windows: readonly LimitWindow[], pool: readonly P[]): BandSlot<P>[] {
  const unmatched = new Map(pool.map((p) => [p.id, p]));
  const own = bandLines(windows).map((w): BandSlot<P> => {
    const id = windowLineId(w);
    const p = id === null ? null : unmatched.get(id) ?? null;
    if (p) unmatched.delete(p.id);
    return { window: w, pool: p };
  });
  const extra = [...unmatched.values()].map((p): BandSlot<P> => ({ window: null, pool: p }));
  const isScoped = (s: BandSlot<P>) => (s.window ? s.window.scoped : s.pool.scoped);
  const lengthOf = (s: BandSlot<P>) => (s.window ? s.window.durationMs : s.pool.lengthMs) ?? Infinity;
  const wide = [...own, ...extra].filter((s) => !isScoped(s)).sort((a, b) => lengthOf(a) - lengthOf(b));
  return [...wide, ...own.filter(isScoped), ...extra.filter(isScoped)];
}
