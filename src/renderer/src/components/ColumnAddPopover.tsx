import Plus from 'lucide-solid/icons/plus';
import AnchoredPopover from '@cujuju/solidjs-anchored-popover';
import { For, Show } from 'solid-js';
import { requestColumn } from '../lib/requestColumns';
import type { SortKey } from '../lib/requestSort';

const CHIP_ICON_PX = 10;

/** The hidden columns, one chip each; it stays open so several can be added. A null `anchor` closes it. */
export function ColumnAddPopover(props: { anchor: HTMLElement | null; before: SortKey | null; hidden: readonly SortKey[]; onShow: (key: SortKey) => void; onClose: () => void }) {
  let panel: HTMLDivElement | undefined;
  /** Each added column moves the button it hangs from, so the list is read for the panel to follow. */
  const anchor = () => {
    void props.hidden.length;
    return props.anchor;
  };
  const title = () => (props.before ? `Add before ${requestColumn(props.before).label}` : 'Add a column');
  return (
    <AnchoredPopover open={() => props.anchor !== null} anchor={anchor} onDismiss={() => props.onClose()} placement="below-start" role="dialog" aria-label={title()}
      class="column-add-panel" contentRef={(el) => { panel = el; }} onShown={() => panel?.querySelector('button')?.focus()}>
      <div class="section-label">{title()}</div>
      <Show when={props.hidden.length > 0} fallback={<span class="muted">Every column is already shown.</span>}>
        <div class="column-add-chips">
          <For each={props.hidden}>
            {(key) => <button type="button" class="column-chip" title={requestColumn(key).title} onClick={() => props.onShow(key)}><Plus size={CHIP_ICON_PX} />{requestColumn(key).label}</button>}
          </For>
        </div>
      </Show>
    </AnchoredPopover>
  );
}
