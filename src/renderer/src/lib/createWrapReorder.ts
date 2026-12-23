import { createEscapeOwner } from '@cujuju/solidjs-hooks';
import { createMemo, createSignal, onCleanup } from 'solid-js';
import { dropTarget, type DropTarget, type ItemRect, type Point } from './wrapReorderGeometry';

/** Pointer travel before a press becomes a drag, so a click never moves anything. */
const ACTIVATE_DISTANCE_PX = 5;
/** The lifted item shrinks slightly. */
const DRAG_SCALE = 0.97;
const CONTROLS = 'button, input, a';

interface Drag { id: string; source: number; ids: readonly string[]; rects: ItemRect[]; el: HTMLElement; start: Point; target: DropTarget }

/** The click that ends a drag must not reach what is under the pointer. */
function swallowNextClick(): void {
  const eat = (e: Event) => { e.stopPropagation(); e.preventDefault(); };
  document.addEventListener('click', eat, { capture: true, once: true });
  requestAnimationFrame(() => document.removeEventListener('click', eat, { capture: true }));
}

/** Drag to reorder variable-width items in a wrapping strip; letting go well above or below removes one. Ported from StockApp. */
export function createWrapReorder(options: { ids: () => readonly string[]; onReorder: (from: number, to: number) => void; onRemove: (id: string) => void }) {
  const nodes = new Map<string, HTMLElement>();
  const [active, setActive] = createSignal<{ id: string; target: DropTarget } | null>(null);
  /** The dragged item; unlike `active`, it doesn't change with every pointer move. */
  const activeId = createMemo(() => active()?.id ?? null);
  let drag: Drag | null = null;
  let stopListening = () => {};

  const end = () => {
    stopListening();
    stopListening = () => {};
    const ended = drag;
    drag = null;
    if (ended) {
      ended.el.style.transform = '';
      setActive(null);
    }
    return ended;
  };

  const begin = (id: string, start: Point): Drag | null => {
    const ids = [...options.ids()];
    const source = ids.indexOf(id);
    const el = nodes.get(id);
    if (source < 0 || !el) return null;
    const rects = ids.flatMap((itemId, index) => {
      const r = nodes.get(itemId)?.getBoundingClientRect();
      return r ? [{ id: itemId, index, left: r.left, top: r.top, right: r.right, bottom: r.bottom }] : [];
    });
    return { id, source, ids, rects, el, start, target: { toIndex: source, indicator: null, tearOff: false } };
  };

  const follow = (d: Drag, p: Point) => {
    d.el.style.transform = `translate(${p.x - d.start.x}px, ${p.y - d.start.y}px) scale(${DRAG_SCALE})`;
    d.target = dropTarget(p, d.rects, d.source);
    setActive({ id: d.id, target: d.target });
  };

  const drop = () => {
    const d = end();
    if (!d) return;
    swallowNextClick();
    const now = options.ids();
    // The strip changed under the drag: its indexes no longer mean anything.
    if (now.length !== d.ids.length || now.some((id, i) => id !== d.ids[i])) return;
    if (d.target.tearOff) options.onRemove(d.id);
    else if (d.target.toIndex !== d.source) options.onReorder(d.source, d.target.toIndex);
  };

  const press = (id: string, e: PointerEvent) => {
    if (e.button !== 0 || drag || (e.target as Element).closest(CONTROLS)) return;
    end();
    const start = { x: e.clientX, y: e.clientY };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      const p = { x: ev.clientX, y: ev.clientY };
      if (!drag && Math.hypot(p.x - start.x, p.y - start.y) < ACTIVATE_DISTANCE_PX) return;
      drag ??= begin(id, start);
      if (drag) follow(drag, p);
    };
    const onUp = (ev: PointerEvent) => { if (ev.pointerId === e.pointerId) drop(); };
    const listeners = new AbortController();
    const { signal } = listeners;
    document.addEventListener('pointermove', onMove, { signal });
    document.addEventListener('pointerup', onUp, { signal });
    document.addEventListener('pointercancel', end, { signal });
    document.addEventListener('contextmenu', end, { signal });
    window.addEventListener('blur', end, { signal });
    stopListening = () => listeners.abort();
  };

  onCleanup(end);
  createEscapeOwner({ open: () => activeId() !== null, onDismiss: end, owns: () => [...nodes.values()] });

  return {
    register: (id: string, el: HTMLElement) => {
      nodes.set(id, el);
      onCleanup(() => { if (nodes.get(id) === el) nodes.delete(id); });
    },
    press,
    activeId,
    isDragging: () => activeId() !== null,
    isActive: (id: string) => activeId() === id,
    isTearOff: (id: string) => active()?.id === id && active()!.target.tearOff,
    dropSide: (id: string) => (active()?.target.indicator?.id === id ? active()!.target.indicator!.side : undefined),
  };
}
