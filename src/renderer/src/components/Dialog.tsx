import { onCleanup, onMount, Show, type JSX } from 'solid-js';
import { Portal } from 'solid-js/web';

/**
 * Centres a dialog vertically on a whole pixel. At a half-pixel offset, borders and text round
 * in opposite directions, so paddings drift by 1px.
 */
function centreOnWholePixel(panel: HTMLElement) {
  const place = () => {
    panel.style.marginTop = `${Math.max(0, Math.floor((window.innerHeight - panel.offsetHeight) / 2))}px`;
  };
  const observer = new ResizeObserver(place);
  observer.observe(panel);
  window.addEventListener('resize', place);
  onCleanup(() => {
    observer.disconnect();
    window.removeEventListener('resize', place);
  });
}

/** Modal rendered on <body>, so it never inherits styles from where it's opened (e.g. a right-aligned table cell). */
export function Dialog(props: { title: string; onClose: () => void; children: JSX.Element; actions?: JSX.Element; class?: string }) {
  const onKey = (e: KeyboardEvent) => e.key === 'Escape' && props.onClose();
  onMount(() => window.addEventListener('keydown', onKey));
  onCleanup(() => window.removeEventListener('keydown', onKey));
  return (
    <Portal>
      <div class="dialog-backdrop" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
        <div class={props.class ? `dialog ${props.class}` : 'dialog'} role="dialog" aria-label={props.title} ref={centreOnWholePixel}>
          <h2 class="card-title">{props.title}</h2>
          {props.children}
          <Show when={props.actions}>
            <div class="dialog-actions">{props.actions}</div>
          </Show>
        </div>
      </div>
    </Portal>
  );
}
