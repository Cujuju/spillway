import Lock from 'lucide-solid/icons/lock';
import Plus from 'lucide-solid/icons/plus';
import Trash from 'lucide-solid/icons/trash';
import X from 'lucide-solid/icons/x';
import { createEffect, createSignal, For, on, onCleanup, Show } from 'solid-js';
import { createWrapReorder } from '../lib/createWrapReorder';
import { LOCKED_COLUMN, requestColumn } from '../lib/requestColumns';
import type { SortKey } from '../lib/requestSort';
import { ColumnAddPopover } from './ColumnAddPopover';

const PILL_ICON_PX = 10;

/** Where + Add puts a column: before a shown one, or (null) back where it was. */
interface AddSlot { before: SortKey | null; anchor: HTMLElement }

/** The shown columns as pills (StockApp's configurator): drag or arrow keys reorder; ×, Delete or dragging off hides. */
export function ColumnPillStrip(props: {
  shown: readonly SortKey[]; hidden: readonly SortKey[];
  onMove: (from: number, to: number) => void; onHide: (key: SortKey) => void; onShow: (key: SortKey, before: SortKey | null) => void;
  onSpotlight: (key: SortKey | null) => void;
}) {
  const [slot, setSlot] = createSignal<AddSlot | null>(null);
  const pills = new Map<SortKey, HTMLElement>();
  let addButton!: HTMLButtonElement;
  const reorder = createWrapReorder({
    ids: () => props.shown,
    onReorder: (from, to) => props.onMove(from, to),
    onRemove: (id) => hide(id as SortKey, false),
  });
  // Undo, redo and reset can also remove the open slot's seam.
  createEffect(() => {
    const before = slot()?.before;
    if (before && (!props.hidden.length || !props.shown.includes(before))) setSlot(null);
  });
  onCleanup(() => props.onSpotlight(null));
  /** The dragged column stays lit; pills it passes over don't take the spotlight. */
  const point = (key: SortKey | null) => { if (!reorder.isDragging()) props.onSpotlight(key); };
  createEffect(on(reorder.activeId, (id) => props.onSpotlight(id as SortKey | null), { defer: true }));

  /** A pill removed by keyboard hands focus to its neighbour. */
  const hide = (key: SortKey, keepFocus: boolean) => {
    const i = props.shown.indexOf(key);
    const next = props.shown[i + 1] ?? props.shown[i - 1];
    props.onSpotlight(null);
    props.onHide(key);
    if (keepFocus) (next ? pills.get(next) : addButton)?.focus();
  };
  const toggleSlot = (before: SortKey | null, anchor: HTMLElement) => setSlot((s) => (s && s.before === before ? null : { before, anchor }));
  const onPillKey = (key: SortKey, e: KeyboardEvent & { currentTarget: HTMLElement }) => {
    if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey || reorder.isDragging()) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const from = props.shown.indexOf(key);
      const to = from + (e.key === 'ArrowLeft' ? -1 : 1);
      if (to < 0 || to >= props.shown.length) return;
      props.onMove(from, to);
      e.currentTarget.focus();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      hide(key, true);
    }
  };

  return (
    <div class="column-strip" classList={{ dragging: reorder.isDragging() }}>
      <span class="column-pill locked" title="Always shown: opens the request">{requestColumn(LOCKED_COLUMN).label}<Lock size={PILL_ICON_PX} aria-hidden="true" /></span>
      <For each={props.shown}>
        {(key) => {
          const { label } = requestColumn(key);
          onCleanup(() => pills.delete(key));
          return (
            <>
              <Show when={props.hidden.length > 0}>
                <button type="button" class="column-seam" classList={{ open: slot()?.before === key }} aria-label={`Add a column before ${label}`} title="Add a column here"
                  onClick={(e) => toggleSlot(key, e.currentTarget)}><span class="column-seam-orb" aria-hidden="true"><Plus size={PILL_ICON_PX} /></span></button>
              </Show>
              <div ref={(el) => { pills.set(key, el); reorder.register(key, el); }} class="column-pill" role="group" tabIndex={0}
                aria-label={`${label} column`} aria-keyshortcuts="ArrowLeft ArrowRight Delete"
                classList={{ lifted: reorder.isActive(key), 'tear-off': reorder.isTearOff(key), 'drop-before': reorder.dropSide(key) === 'before', 'drop-after': reorder.dropSide(key) === 'after' }}
                onPointerDown={(e) => reorder.press(key, e)} onKeyDown={(e) => onPillKey(key, e)}
                onPointerEnter={() => point(key)} onPointerLeave={() => point(null)}
                onFocusIn={() => point(key)} onFocusOut={() => point(null)}>
                {label}
                <Show when={reorder.isTearOff(key)}><span class="column-tear-badge" aria-hidden="true"><Trash size={PILL_ICON_PX} /></span></Show>
                <button type="button" class="column-pill-remove" aria-label={`Hide ${label}`} title={`Hide ${label}`} onClick={(e) => hide(key, e.detail === 0)}><X size={PILL_ICON_PX} /></button>
              </div>
            </>
          );
        }}
      </For>
      <button ref={addButton} type="button" class="column-add" classList={{ open: slot()?.before === null }} aria-haspopup="dialog" aria-expanded={slot()?.before === null}
        onClick={(e) => toggleSlot(null, e.currentTarget)}><Plus size={PILL_ICON_PX} />Add</button>
      <ColumnAddPopover anchor={slot()?.anchor ?? null} before={slot()?.before ?? null} hidden={props.hidden}
        onShow={(key) => {
          const before = slot()?.before ?? null;
          props.onShow(key, before);
          // The last hidden column takes the seams with it.
          if (!props.hidden.length) { setSlot(null); addButton.focus(); }
        }}
        onClose={() => { slot()?.anchor.focus(); setSlot(null); }} />
    </div>
  );
}
