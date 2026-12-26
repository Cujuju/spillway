import '../styles/viewPane.css';
import { createContext, createEffect, ErrorBoundary, Show, useContext, type Accessor, type JSX } from 'solid-js';
import type { PaneState } from '../lib/viewPanes';

const ViewShown = createContext<Accessor<boolean>>(() => true);
/** Whether the surrounding view is open; true outside a ViewPane. Timers in a view pause while it is closed. */
export const useViewShown = (): Accessor<boolean> => useContext(ViewShown);

/** Holds a closed view's failure until the view is opened, then lets the app's own error screen show it. */
function HeldFailure(props: { error: unknown; shown: boolean }) {
  createEffect(() => { if (!props.shown) console.error('[view] a closed view failed:', props.error); });
  return <Show when={props.shown}>{(() => { throw props.error; })()}</Show>;
}

/** A page view kept after its first use. A closed one holds its layout but is skipped by painting, focus and assistive tech. `fixed` views scroll inside themselves. */
export function ViewPane(props: { mounted: boolean; state: PaneState; fixed?: boolean; children: JSX.Element }) {
  const shown = () => props.state === 'shown';
  return (
    <Show when={props.mounted}>
      <div class={`view-pane ${props.state}${props.fixed ? ' fixed' : ''}`}>
        <ErrorBoundary fallback={(error: unknown) => <HeldFailure error={error} shown={shown()} />}>
          <ViewShown.Provider value={shown}>{props.children}</ViewShown.Provider>
        </ErrorBoundary>
      </div>
    </Show>
  );
}
