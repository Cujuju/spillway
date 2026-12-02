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

/** Native modal <dialog> on <body>: inherits no opener styles, and makes the app inert so focus can't leave it. Only `onClose` closes it. */
export function Dialog(props: { title: string; onClose: () => void; children: JSX.Element; actions?: JSX.Element; class?: string }) {
  let modal!: HTMLDialogElement;
  const opener = document.activeElement;
  // Cancelling Escape's keydown stops the browser's own close request, which would hide the dialog without its owner.
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    props.onClose();
  };
  onMount(() => {
    window.addEventListener('keydown', onKey);
    modal.showModal();
  });
  onCleanup(() => {
    window.removeEventListener('keydown', onKey);
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
  });
  return (
    <Portal>
      <dialog
        ref={modal}
        class="dialog-backdrop"
        aria-label={props.title}
        onCancel={(e) => {
          e.preventDefault();
          props.onClose();
        }}
        onClick={(e) => e.target === e.currentTarget && props.onClose()}
      >
        <div class={props.class ? `dialog ${props.class}` : 'dialog'} ref={centreOnWholePixel}>
          <h2 class="card-title">{props.title}</h2>
          {props.children}
          <Show when={props.actions}>
            <div class="dialog-actions">{props.actions}</div>
          </Show>
        </div>
      </dialog>
    </Portal>
  );
}
