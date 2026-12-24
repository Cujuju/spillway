import { REQUEST_COLUMNS, type SortKey } from './requestSort';

/** The Requests table's saved columns. `hidden` rather than visible, so a column added in an update shows up. */
export interface ColumnLayout {
  /** Every movable column, hidden ones included, left to right. */
  order: readonly SortKey[];
  hidden: readonly SortKey[];
}

/** Always first and shown: its cell opens the request inspector. */
export const LOCKED_COLUMN: SortKey = 'time';
const MOVABLE: readonly SortKey[] = REQUEST_COLUMNS.map((c) => c.key).filter((k) => k !== LOCKED_COLUMN);
export const DEFAULT_LAYOUT: ColumnLayout = { order: MOVABLE, hidden: [] };

const COLUMN_BY_KEY = new Map(REQUEST_COLUMNS.map((c) => [c.key, c]));
export const requestColumn = (key: SortKey) => COLUMN_BY_KEY.get(key)!;

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
export const isColumnLayout = (v: unknown): v is ColumnLayout =>
  !!v && typeof v === 'object' && isStrings((v as ColumnLayout).order) && isStrings((v as ColumnLayout).hidden);

/** Fits a saved layout to this version's columns: unknown ones go, and a new one joins after its default neighbour. */
export function currentLayout(saved: ColumnLayout): ColumnLayout {
  const order = [...new Set(saved.order)].filter((k) => MOVABLE.includes(k));
  MOVABLE.forEach((key, i) => {
    if (!order.includes(key)) order.splice(i === 0 ? 0 : order.indexOf(MOVABLE[i - 1]!) + 1, 0, key);
  });
  return { order, hidden: order.filter((k) => saved.hidden.includes(k)) };
}

export const shownColumns = (l: ColumnLayout): SortKey[] => l.order.filter((k) => !l.hidden.includes(k));

export const hideColumn = (l: ColumnLayout, key: SortKey): ColumnLayout =>
  (l.order.includes(key) && !l.hidden.includes(key) ? { ...l, hidden: [...l.hidden, key] } : l);

/** Shows `key` just before a shown column; null returns it to where it was. */
export function showColumn(l: ColumnLayout, key: SortKey, before: SortKey | null): ColumnLayout {
  const hidden = l.hidden.filter((k) => k !== key);
  if (before === null) return { ...l, hidden };
  const order = l.order.filter((k) => k !== key);
  order.splice(order.indexOf(before), 0, key);
  return { order, hidden };
}

/** Moves a shown column; both indexes count shown columns only, and hidden columns keep their neighbours. */
export function moveColumn(l: ColumnLayout, from: number, to: number): ColumnLayout {
  const shown = shownColumns(l);
  const key = shown[from];
  if (key === undefined || shown[to] === undefined || from === to) return l;
  const order = l.order.filter((k) => k !== key);
  order.splice(order.indexOf(shown[to]) + (to > from ? 1 : 0), 0, key);
  return { ...l, order };
}

const sameKeys = (a: readonly SortKey[], b: readonly SortKey[]) => a.length === b.length && a.every((k, i) => k === b[i]);
/** Same columns on screen in the same order. */
export const sameLayout = (a: ColumnLayout, b: ColumnLayout): boolean => sameKeys(shownColumns(a), shownColumns(b));
