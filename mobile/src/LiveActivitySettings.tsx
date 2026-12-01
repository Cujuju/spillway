import { createMemo, createSignal, For, onMount, Show } from 'solid-js';
import { quotaActivityContent, quotaWindowID } from '@shared/mobileQuotaActivity';
import { providerLabel } from '@shared/trayValues';
import type { MobileSnapshot } from '@shared/mobileCompanion';
import { desktop } from './desktop';

export function LiveActivitySettings(props: { snapshot: MobileSnapshot }) {
  const [enabled, setEnabled] = createSignal(false);
  const [supported, setSupported] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [hidden, setHidden] = createSignal<string[]>([]);
  const [error, setError] = createSignal('');
  const providers = () => props.snapshot.providerQuotaPools ?? [];
  const content = createMemo(() => quotaActivityContent(props.snapshot, hidden()));

  onMount(() => {
    void desktop.activityStatus().then((status) => {
      setSupported(true);
      setEnabled(status.active);
      setHidden(status.hidden);
    }).catch(() => undefined);
  });

  async function apply(stop: boolean) {
    setBusy(true);
    setError('');
    try {
      if (stop) await desktop.endActivity();
      else await desktop.setActivity(hidden(), content());
      setEnabled(!stop);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }

  return <Show when={supported()}>
    <section class="card connection">
      <h2>Live Activity</h2>
      <p class="secondary">Choose the quota bars to show on your Lock Screen.</p>
      <For each={providers()}>{({ provider, columns }) => <fieldset disabled={busy()}>
        <legend>{providerLabel(provider)}</legend>
        <For each={columns}>{({ label }) => {
          const id = quotaWindowID(provider, label);
          return <label><input type="checkbox" checked={!hidden().includes(id)} onChange={(event) =>
            setHidden((previous) => event.currentTarget.checked ? previous.filter((x) => x !== id) : [...previous, id])} /> {label}</label>;
        }}</For>
      </fieldset>}</For>
      <button class="button primary" disabled={busy() || !content().providers.length} onClick={() => void apply(false)}>
        {enabled() ? 'Update Live Activity' : 'Start Live Activity'}
      </button>
      <Show when={enabled()}><button class="button" disabled={busy()} onClick={() => void apply(true)}>End Live Activity</button></Show>
      <Show when={error()}><p class="notice" role="alert">{error()}</p></Show>
    </section>
  </Show>;
}
