import ArrowDown from 'lucide-solid/icons/arrow-down';
import ArrowUp from 'lucide-solid/icons/arrow-up';
import { For, Show } from 'solid-js';
import { nextSort, REQUEST_COLUMNS, type RequestSort } from '../lib/requestSort';

const SORT_ARROW_PX = 11;

export function ActivityRequestTableHeader(props: { sort: RequestSort; onSort: (sort: RequestSort) => void }) {
  return (
    <thead>
      <tr>
        <For each={REQUEST_COLUMNS}>
          {(col) => (
            <th class={col.num ? 'num' : undefined} title={col.title} aria-sort={props.sort.key === col.key ? (props.sort.desc ? 'descending' : 'ascending') : undefined}>
              <button type="button" class="sort-btn" onClick={() => props.onSort(nextSort(props.sort, col.key))}>
                {col.label}
                <Show when={props.sort.key === col.key}>
                  <Show when={props.sort.desc} fallback={<ArrowUp size={SORT_ARROW_PX} />}>
                    <ArrowDown size={SORT_ARROW_PX} />
                  </Show>
                </Show>
              </button>
            </th>
          )}
        </For>
      </tr>
    </thead>
  );
}
