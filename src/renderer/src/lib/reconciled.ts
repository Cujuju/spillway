import type { Signal } from 'solid-js';
import { createStore, reconcile, unwrap } from 'solid-js/store';

/**
 * Lists from main, diffed in by `id` (else by position), so `<For>` keeps each row's DOM, state and focus.
 * Fits `createResource` storage. Setter returns plain data. Unwrap getter values.
 */
export function createReconciled<T>(initial: T): Signal<T> {
  const [state, setState] = createStore({ value: initial });
  const set = (next: T | ((prev: T) => T)) => {
    const value = typeof next === 'function' ? (next as (prev: T) => T)(unwrap(state.value)) : next;
    setState('value', reconcile(value, { key: 'id' }));
    return unwrap(state.value);
  };
  // The getter is an accessor: callers read it inside their own tracked scopes.
  // oxlint-disable-next-line solid/reactivity
  return [() => state.value, set as Signal<T>[1]];
}
