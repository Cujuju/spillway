import ArrowDown from 'lucide-solid/icons/arrow-down';
import ArrowUp from 'lucide-solid/icons/arrow-up';
import { For, Show } from 'solid-js';
import { OLDER_DAYS_WINDOW } from '@shared/activityOlder';
import { dayLabel } from '../lib/format';
import type { OlderDayList } from '../lib/olderActivity';
import { nextSort, REQUEST_COLUMNS, type RequestSort } from '../lib/requestSort';
import { REQUEST_COLUMN_COUNT } from './RequestRow';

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

export function ActivityRequestOlderDays(props: { older: OlderDayList }) {
  return (
    <Show when={props.older.enabled()}>
      <tbody>
        <tr>
          <td class="more-cell" colSpan={REQUEST_COLUMN_COUNT}>
            <div class="older-days">
              <Show when={props.older.error()}>
                {(message) => <span class="older-note">ClickHouse is unavailable, so older requests can't be shown. {message()}</span>}
              </Show>
              <Show when={!props.older.exhausted()} fallback={<span class="muted">No earlier requests in ClickHouse.</span>}>
                <span class="muted">
                  {props.older.from() ? `Read from ClickHouse back to ${dayLabel(props.older.from()!)}.` : 'Requests older than local retention are kept in ClickHouse.'}
                </span>
                <button type="button" class="btn ghost" disabled={props.older.loading()} onClick={() => props.older.load()}>
                  {props.older.loading() ? 'Loading…' : props.older.error() ? 'Retry' : `Show ${OLDER_DAYS_WINDOW} earlier days`}
                </button>
              </Show>
            </div>
          </td>
        </tr>
      </tbody>
    </Show>
  );
}
