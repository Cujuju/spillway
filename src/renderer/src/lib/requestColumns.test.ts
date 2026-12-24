import { createRoot, createSignal } from 'solid-js';
import { describe, expect, it } from 'vitest';
import { createLayoutHistory } from './layoutHistory';
import { currentLayout, DEFAULT_LAYOUT, hideColumn, isColumnLayout, LOCKED_COLUMN, moveColumn, sameLayout, showColumn, shownColumns, type ColumnLayout } from './requestColumns';
import { REQUEST_COLUMNS, type SortKey } from './requestSort';
import { dropTarget, type ItemRect } from './wrapReorderGeometry';

const layout = (order: SortKey[], hidden: SortKey[] = []): ColumnLayout => ({ order, hidden });

describe('column layout', () => {
  it('starts with every column except the locked one, in table order', () => {
    expect([LOCKED_COLUMN, ...shownColumns(DEFAULT_LAYOUT)]).toEqual(REQUEST_COLUMNS.map((c) => c.key));
  });
  it('drops unknown, repeated and locked keys, and places new columns after their default neighbour', () => {
    const saved = { order: ['speed', 'gone', 'account', 'speed', 'time'], hidden: ['account', 'gone', 'time'] } as unknown as ColumnLayout;
    const fitted = currentLayout(saved);
    expect([...fitted.order].sort()).toEqual([...DEFAULT_LAYOUT.order].sort());
    expect(fitted.order.slice(0, 3)).toEqual(['speed', 'account', 'effort']);
    expect(fitted.hidden).toEqual(['account']);
    expect(currentLayout(DEFAULT_LAYOUT)).toEqual(DEFAULT_LAYOUT);
  });
  it('rejects malformed saved values', () => {
    expect(isColumnLayout({ order: ['cost'], hidden: [] })).toBe(true);
    for (const v of [null, [], { order: ['cost'] }, { order: [1], hidden: [] }]) expect(isColumnLayout(v)).toBe(false);
  });
  it('returns a hidden column to its place, or before a chosen one', () => {
    const hidden = hideColumn(layout(['effort', 'cost', 'speed']), 'cost');
    expect(shownColumns(hidden)).toEqual(['effort', 'speed']);
    expect(shownColumns(showColumn(hidden, 'cost', null))).toEqual(['effort', 'cost', 'speed']);
    expect(shownColumns(showColumn(hidden, 'cost', 'effort'))).toEqual(['cost', 'effort', 'speed']);
  });
  it('moves by shown position, whatever is hidden between', () => {
    const l = layout(['effort', 'client', 'cost', 'speed'], ['client']);
    expect(shownColumns(moveColumn(l, 0, 1))).toEqual(['cost', 'effort', 'speed']);
    expect(shownColumns(moveColumn(l, 2, 0))).toEqual(['speed', 'effort', 'cost']);
    expect(moveColumn(l, 0, 3)).toBe(l);
  });
});

// Tests inspect current signal values synchronously.
/* oxlint-disable solid/reactivity */
it('undoes and redoes layout changes, skipping ones that change nothing', () => createRoot((dispose) => {
  const [value, setValue] = createSignal(DEFAULT_LAYOUT);
  const history = createLayoutHistory(value, setValue, sameLayout);
  history.change(DEFAULT_LAYOUT);
  expect(history.canUndo()).toBe(false);
  history.change(hideColumn(value(), 'cost'));
  history.change(hideColumn(value(), 'speed'));
  history.undo();
  expect(value().hidden).toEqual(['cost']);
  history.redo();
  expect(value().hidden).toEqual(['cost', 'speed']);
  history.undo();
  history.change(hideColumn(value(), 'client'));
  expect(history.canRedo()).toBe(false);
  history.undo();
  history.undo();
  expect(value()).toEqual(DEFAULT_LAYOUT);
  dispose();
}));
/* oxlint-enable solid/reactivity */

describe('dropTarget', () => {
  /** Two lines: a (0–40) and b (44–144) above c (0–60) and d (64–90). */
  const rects: ItemRect[] = ([['a', 0, 40, 0], ['b', 44, 144, 0], ['c', 0, 60, 26], ['d', 64, 90, 26]] as const)
    .map(([id, left, right, top], index) => ({ id, index, left, right, top, bottom: top + 22 }));
  it('drops before or after by each item’s own middle, across lines', () => {
    expect(dropTarget({ x: 100, y: 10 }, rects, 0)).toEqual({ toIndex: 1, indicator: { id: 'b', side: 'after' }, tearOff: false });
    expect(dropTarget({ x: 10, y: 37 }, rects, 0)).toEqual({ toIndex: 1, indicator: { id: 'c', side: 'before' }, tearOff: false });
    expect(dropTarget({ x: 5, y: 10 }, rects, 3)).toEqual({ toIndex: 0, indicator: { id: 'a', side: 'before' }, tearOff: false });
  });
  it('stays put beside itself and just off the strip, and tears off further away', () => {
    expect(dropTarget({ x: 60, y: 10 }, rects, 0)).toEqual({ toIndex: 0, indicator: null, tearOff: false });
    expect(dropTarget({ x: 100, y: -15 }, rects, 0)).toEqual({ toIndex: 0, indicator: null, tearOff: false });
    expect(dropTarget({ x: 100, y: 90 }, rects, 0)).toMatchObject({ toIndex: 0, tearOff: true });
  });
});
