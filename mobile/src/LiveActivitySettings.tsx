import { createEffect, createMemo, createSignal, For, on, onMount, Show } from 'solid-js';
import { quotaActivityContent, quotaWindowID } from '@shared/mobileQuotaActivity';
import { providerLabel } from '@shared/trayValues';
import type { MobileSnapshot } from '@shared/mobileCompanion';
import { ProviderGlyph } from '@/components/ui';
import { Check } from '@/lib/icons';
import { desktop } from './desktop';

const CHECK_SIZE = 18;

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
  // The app can start the activity on its own; keep the button current. The selection stays as the user left it.
  createEffect(on(() => props.snapshot, () => {
    if (busy()) return;
    void desktop.activityStatus().then((status) => { if (!busy()) setEnabled(status.active); }).catch(() => undefined);
  }, { defer: true }));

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
      <For each={providers()}>{({ provider, columns }) => <div class="choice-group">
        <h3 class="group-label"><ProviderGlyph provider={provider} size="sm" />{providerLabel(provider)}</h3>
        <div class="card choice-list">
          <For each={columns}>{({ label }) => {
            const id = quotaWindowID(provider, label);
            const shown = () => !hidden().includes(id);
            return <button class="choice" role="checkbox" aria-checked={shown()} disabled={busy()} onClick={() =>
              setHidden((previous) => shown() ? [...previous, id] : previous.filter((x) => x !== id))}>
              <span class="choice-label">{label}</span><Show when={shown()}><Check size={CHECK_SIZE} aria-hidden="true" /></Show>
            </button>;
          }}</For>
        </div>
      </div>}</For>
      <button class="button primary" disabled={busy() || !content().providers.length} onClick={() => void apply(false)}>
        {enabled() ? 'Update Live Activity' : 'Start Live Activity'}
      </button>
      <Show when={enabled()}><button class="button" disabled={busy()} onClick={() => void apply(true)}>End Live Activity</button></Show>
      <Show when={error()}><p class="notice" role="alert">{error()}</p></Show>
    </section>
  </Show>;
}
