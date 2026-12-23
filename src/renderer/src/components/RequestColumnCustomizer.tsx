import Redo2 from 'lucide-solid/icons/redo-2';
import RotateCcw from 'lucide-solid/icons/rotate-ccw';
import Undo2 from 'lucide-solid/icons/undo-2';
import { createEscapeOwner } from '@cujuju/solidjs-hooks';
import { onCleanup, onMount } from 'solid-js';
import { createLayoutHistory } from '../lib/layoutHistory';
import { isMac } from '../lib/platform';
import { DEFAULT_LAYOUT, hideColumn, moveColumn, sameLayout, showColumn, shownColumns, type ColumnLayout } from '../lib/requestColumns';
import type { SortKey } from '../lib/requestSort';
import { ColumnPillStrip } from './ColumnPillStrip';

const BANNER_ICON_PX = 11;
const UNDO_KEYS = isMac ? '⌘Z' : 'Ctrl+Z';
const REDO_KEYS = isMac ? '⇧⌘Z' : 'Ctrl+Shift+Z';

/** Shows, hides and reorders the Requests table's columns, live and saved as you go. Follows StockApp's Positions configurator. */
export function RequestColumnCustomizer(props: { layout: ColumnLayout; onLayout: (l: ColumnLayout) => void; onSpotlight: (key: SortKey | null) => void; onClose: () => void }) {
  let root!: HTMLElement;
  const history = createLayoutHistory(() => props.layout, (l) => props.onLayout(l), sameLayout);
  createEscapeOwner({ open: () => true, onDismiss: () => props.onClose(), owns: () => [root] });

  onMount(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || !(isMac ? e.metaKey : e.ctrlKey)) return;
      // Text fields keep their own undo.
      if (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.matches('input, textarea'))) return;
      const key = e.key.toLowerCase();
      if (key !== 'z' && !(key === 'y' && !isMac)) return;
      e.preventDefault();
      if (key === 'y' || e.shiftKey) history.redo();
      else history.undo();
    };
    document.addEventListener('keydown', onKey);
    onCleanup(() => document.removeEventListener('keydown', onKey));
  });

  return (
    <section ref={root} class="column-customizer" aria-label="Customize columns">
      <div class="column-banner">
        <span class="section-label">Columns</span>
        <span class="muted">Drag pills · Hover to spotlight · + Add</span>
        <div class="column-banner-actions">
          <button type="button" class="btn ghost" disabled={!history.canUndo()} title={`Undo (${UNDO_KEYS})`} onClick={() => history.undo()}><Undo2 size={BANNER_ICON_PX} />Undo</button>
          <button type="button" class="btn ghost" disabled={!history.canRedo()} title={`Redo (${REDO_KEYS})`} onClick={() => history.redo()}><Redo2 size={BANNER_ICON_PX} />Redo</button>
          <button type="button" class="btn ghost" disabled={sameLayout(props.layout, DEFAULT_LAYOUT)} title="Show every column in the original order" onClick={() => history.change(DEFAULT_LAYOUT)}><RotateCcw size={BANNER_ICON_PX} />Reset</button>
          <button type="button" class="btn primary" onClick={() => props.onClose()}>Done</button>
        </div>
      </div>
      <ColumnPillStrip shown={shownColumns(props.layout)} hidden={props.layout.hidden}
        onMove={(from, to) => history.change(moveColumn(props.layout, from, to))}
        onHide={(key) => history.change(hideColumn(props.layout, key))}
        onShow={(key, before) => history.change(showColumn(props.layout, key, before))}
        onSpotlight={props.onSpotlight} />
    </section>
  );
}
