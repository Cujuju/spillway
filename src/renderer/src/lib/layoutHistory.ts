import { batch, createSignal, type Accessor } from 'solid-js';

/** Undo steps kept per customizing session (StockApp's limit). */
const MAX_STEPS = 50;

/** Undo and redo over one immutable value; `same` marks changes not worth a step. */
export function createLayoutHistory<T>(value: Accessor<T>, setValue: (v: T) => void, same: (a: T, b: T) => boolean) {
  const [past, setPast] = createSignal<readonly T[]>([]);
  const [future, setFuture] = createSignal<readonly T[]>([]);
  const step = (from: Accessor<readonly T[]>, setFrom: (v: readonly T[]) => void, to: Accessor<readonly T[]>, setTo: (v: readonly T[]) => void) => {
    const next = from().at(-1);
    if (next === undefined) return;
    batch(() => {
      setFrom(from().slice(0, -1));
      setTo([...to(), value()]);
      setValue(next);
    });
  };
  return {
    canUndo: () => past().length > 0,
    canRedo: () => future().length > 0,
    change: (next: T) => {
      if (same(value(), next)) return;
      batch(() => {
        setPast([...past(), value()].slice(-MAX_STEPS));
        setFuture([]);
        setValue(next);
      });
    },
    undo: () => step(past, setPast, future, setFuture),
    redo: () => step(future, setFuture, past, setPast),
  };
}
