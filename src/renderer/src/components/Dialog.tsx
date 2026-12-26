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

/**
 * Returns focus to the dialog's opener. An action may disable the opener until it finishes, so it then
 * gets focus when re-enabled, unless focus moved to anything else meanwhile.
 */
function restoreFocus(opener: Element | null) {
  if (!(opener instanceof HTMLElement) || !opener.isConnected) return;
  if (!opener.matches(':disabled')) return opener.focus();
  const cancel = () => {
    observer.disconnect();
    document.removeEventListener('focusin', cancel);
  };
  const observer = new MutationObserver(() => {
    if (opener.matches(':disabled')) return;
    cancel();
    if (opener.isConnected) opener.focus();
  });
  observer.observe(opener, { attributes: true, attributeFilter: ['disabled'] });
  document.addEventListener('focusin', cancel);
}

// Dialogs and their pickers portal to <body>, outside the app root, so they stay live while it's inert.
const openDialogs: symbol[] = [];
const appRoot = () => document.getElementById('root');

/** Modal rendered on <body>, so it never inherits styles from where it's opened (e.g. a right-aligned table cell). */
export function Dialog(props: { title: string; onClose: () => void; children: JSX.Element; actions?: JSX.Element; class?: string }) {
  let panel!: HTMLDivElement;
  const opener = document.activeElement;
  const self = Symbol('dialog');
  // One opened from another closes first.
  const onKey = (e: KeyboardEvent) => e.key === 'Escape' && openDialogs.at(-1) === self && props.onClose();
  onMount(() => {
    window.addEventListener('keydown', onKey);
    // An inert app keeps keyboard focus out of the page, so it can't switch pages and unmount the dialog.
    openDialogs.push(self);
    appRoot()?.setAttribute('inert', '');
    panel.focus();
  });
  onCleanup(() => {
    window.removeEventListener('keydown', onKey);
    openDialogs.splice(openDialogs.indexOf(self), 1);
    if (openDialogs.length === 0) appRoot()?.removeAttribute('inert');
    restoreFocus(opener);
  });
  return (
    <Portal>
      <div class="dialog-backdrop" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
        <div
          class={props.class ? `dialog ${props.class}` : 'dialog'}
          role="dialog"
          aria-modal="true"
          aria-label={props.title}
          tabIndex={-1}
          ref={(el) => { panel = el; centreOnWholePixel(el); }}
        >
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
