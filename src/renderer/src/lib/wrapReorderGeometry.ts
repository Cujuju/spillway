/* Drop targets for a wrapping strip of variable-width items. Ported from StockApp's wrapReorderGeometry. */

/** Items whose tops differ by less than this share of their height sit on one line. */
const SAME_LINE_HEIGHT_RATIO = 0.5;
/** Slack past the strip's edges, in px, before a drop there does nothing. */
const OFF_STRIP_X_PX = 48;
const OFF_STRIP_Y_PX = 10;
/** Distance above or below the strip, in px, where letting go removes the item. */
const TEAR_OFF_PX = 28;

export interface Point { x: number; y: number }
export interface ItemRect { id: string; index: number; left: number; top: number; right: number; bottom: number }
export interface DropIndicator { id: string; side: 'before' | 'after' }
export interface DropTarget { toIndex: number; indicator: DropIndicator | null; tearOff: boolean }

interface Line { top: number; bottom: number; items: ItemRect[] }

function lines(rects: readonly ItemRect[]): Line[] {
  const out: Line[] = [];
  for (const rect of rects) {
    const line = out.at(-1);
    const first = line?.items[0];
    if (line && first && Math.abs(rect.top - first.top) < (first.bottom - first.top) * SAME_LINE_HEIGHT_RATIO) {
      line.items.push(rect);
      line.bottom = Math.max(line.bottom, rect.bottom);
    } else out.push({ top: rect.top, bottom: rect.bottom, items: [rect] });
  }
  return out;
}

/** Where an item dragged from `source` lands when let go at `pointer`; `rects` are in strip order. */
export function dropTarget(pointer: Point, rects: readonly ItemRect[], source: number): DropTarget {
  const stay: DropTarget = { toIndex: source, indicator: null, tearOff: false };
  if (!rects.length) return stay;
  const top = Math.min(...rects.map((r) => r.top));
  const bottom = Math.max(...rects.map((r) => r.bottom));
  if (pointer.y < top - TEAR_OFF_PX || pointer.y > bottom + TEAR_OFF_PX) return { ...stay, tearOff: true };
  if (pointer.y < top - OFF_STRIP_Y_PX || pointer.y > bottom + OFF_STRIP_Y_PX
    || pointer.x < Math.min(...rects.map((r) => r.left)) - OFF_STRIP_X_PX || pointer.x > Math.max(...rects.map((r) => r.right)) + OFF_STRIP_X_PX) return stay;

  const distance = (l: Line) => Math.max(l.top - pointer.y, pointer.y - l.bottom, 0);
  const line = lines(rects).reduce((best, l) => (distance(l) < distance(best) ? l : best));
  const next = line.items.find((r) => pointer.x < (r.left + r.right) / 2);
  const last = line.items.at(-1)!;
  const slot = next ? next.index : last.index + 1;
  if (slot === source || slot === source + 1) return stay;
  return {
    toIndex: slot > source ? slot - 1 : slot,
    indicator: next ? { id: next.id, side: 'before' } : { id: last.id, side: 'after' },
    tearOff: false,
  };
}
