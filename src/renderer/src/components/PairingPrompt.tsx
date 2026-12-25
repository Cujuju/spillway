import { Show } from 'solid-js';
import { PAIRING_TTL_MINUTES, pairingCodeText } from '@shared/webAccess';
import { instances } from '../lib/instances';
import { Dialog } from './ui';

/** The code another computer asked for, on whatever page is open. It closes by itself once used, expired or dismissed. */
export function PairingPrompt() {
  const dismiss = () => void window.api.dismissPairing().catch((err) => console.error('[instances] dismissing the code failed:', err));
  return (
    <Show when={instances().pairing}>{(request) => (
      <Dialog title={`Link with ${request().name}?`} onClose={dismiss} actions={<button type="button" class="btn" onClick={dismiss}>Don't link</button>}>
        <p>Type this code on the other computer:</p>
        <p class="pairing-code" role="status">{pairingCodeText(request().code)}</p>
        <p class="secondary">It works once, for {PAIRING_TTL_MINUTES} minutes. Enter it only on a computer you are using yourself: whoever has it can control this Spillway, accounts included.</p>
      </Dialog>
    )}</Show>
  );
}
