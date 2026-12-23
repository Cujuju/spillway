import { createSignal, For, Show } from 'solid-js';
import type { StoredActivityEvent } from '@shared/types';
import type { SortKey } from '../lib/requestSort';
import { shownText } from '../store';
import { REQUEST_CELLS } from './requestCells';
import { RequestInspector } from './RequestInspector';

/** One attempt. A failure's error gets its own line so it never widens the columns. */
export function RequestRow(props: { e: StoredActivityEvent; account: (authIndex: string | null) => string; columns: readonly SortKey[] }) {
  const [inspect, setInspect] = createSignal(false);
  const errorText = () => shownText(props.e.error ?? '');
  return (
    <>
      <tr classList={{ 'has-error': !!errorText() }}>
        <For each={props.columns}>
          {(key) => {
            const Cell = REQUEST_CELLS[key];
            return <Cell e={props.e} account={props.account} inspecting={inspect()} onInspect={() => setInspect((v) => !v)} />;
          }}
        </For>
      </tr>
      <Show when={inspect()}><tr><td colSpan={props.columns.length}><RequestInspector traceId={props.e.traceId} /></td></tr></Show>
      <Show when={errorText()}>
        <tr class="error-row">
          <td colSpan={props.columns.length}><div class="truncate" title={errorText()}>{errorText()}</div></td>
        </tr>
      </Show>
    </>
  );
}
