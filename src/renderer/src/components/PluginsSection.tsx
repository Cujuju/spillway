import SlidersHorizontal from 'lucide-solid/icons/sliders-horizontal';
import Trash2 from 'lucide-solid/icons/trash';
import { createResource, createSignal, For, Show } from 'solid-js';
import type { InstalledPlugin, PluginList } from '@shared/plugins';
import { HoverTip } from './ChartTip';
import { PluginSettingsDialog } from './PluginSettingsDialog';
import { PluginStoreDialog } from './PluginStoreDialog';
import { Dialog, Notice, Toggle } from './ui';
import { createReconciled } from '@/lib/reconciled';

const ICON_PX = 14;

export function PluginsSection() {
  // Reconciled by plugin ID, so a refresh keeps each row and the button focus returns to after a dialog.
  const [list, { mutate }] = createResource(() => window.api.plugins(), { storage: createReconciled });
  const [storeOpen, setStoreOpen] = createSignal(false);
  const [deleting, setDeleting] = createSignal<InstalledPlugin | null>(null);
  const [editing, setEditing] = createSignal<InstalledPlugin | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const current = () => list.error ? undefined : list();

  const change = async (run: () => Promise<PluginList>) => {
    setBusy(true);
    setError(null);
    try {
      mutate(await run());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = (id: string) => {
    setDeleting(null);
    void change(() => window.api.deletePlugin(id));
  };

  return (
    <section class="page-section">
      <div class="section-head">
        <div class="spacer">
          <h2 class="card-title">Plugins</h2>
          <div class="list-row-help">Proxy add-ons from its plugin store, such as extra sign-in providers</div>
        </div>
        <Show when={current()?.supported}>
          <button class="btn primary" disabled={busy()} onClick={() => setStoreOpen(true)}>Plugin store</button>
        </Show>
      </div>

      <Show when={list.error as Error | undefined}>
        {(err) => <Notice tone="error">{err().message}</Notice>}
      </Show>
      <Show when={current()?.supported === false}>
        <Notice>This proxy build can't load plugins.</Notice>
      </Show>
      <Show when={error()}>
        <Notice tone="error">{error()}</Notice>
      </Show>

      <Show when={list.loading || current()?.supported}>
        <div class="card flush">
          <table class="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Version</th>
                <th>Status</th>
                <th class="col-enabled">Enabled</th>
                <th class="row-actions" />
              </tr>
            </thead>
            <tbody>
              <For
                each={current()?.plugins}
                fallback={
                  <tr>
                    <td colSpan={5} class="muted empty-row">
                      {list.loading ? 'Loading…' : 'No plugins. Open the plugin store to add providers such as Gemini CLI.'}
                    </td>
                  </tr>
                }
              >
                {(plugin) => (
                  <tr>
                    <td class="fill truncate" title={plugin.name}>{plugin.name}</td>
                    <td class="muted tabular nowrap">{plugin.version}</td>
                    <td class="nowrap">
                      <Show when={plugin.configError} fallback={plugin.loaded ? 'Loaded' : plugin.enabled ? 'Not loaded' : 'Off'}>
                        {(reason) => (
                          <HoverTip title="Settings rejected" rows={[{ label: 'Plugin', value: plugin.name }, { label: 'Error', value: reason() }]}>
                            <span class="badge red">Settings rejected</span>
                          </HoverTip>
                        )}
                      </Show>
                    </td>
                    <td class="col-enabled">
                      <Toggle
                        value={plugin.enabled}
                        disabled={busy()}
                        label={`Use ${plugin.name}`}
                        onChange={(enabled) => void change(() => window.api.setPluginEnabled(plugin.id, enabled))}
                      />
                    </td>
                    <td class="row-actions">
                      <div class="row-actions-bar">
                        <Show when={plugin.settings.length > 0}>
                          <button
                            class="btn ghost icon-btn"
                            title="Settings"
                            aria-label={`${plugin.name} settings`}
                            disabled={busy()}
                            onClick={() => setEditing(plugin)}
                          >
                            <SlidersHorizontal size={ICON_PX} />
                          </button>
                        </Show>
                        <button
                          class="btn ghost icon-btn"
                          title="Remove"
                          aria-label={`Remove ${plugin.name}`}
                          disabled={busy()}
                          onClick={() => setDeleting(plugin)}
                        >
                          <Trash2 size={ICON_PX} />
                        </button>
                      </div>
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </Show>

      <Show when={storeOpen()}>
        <PluginStoreDialog onClose={() => setStoreOpen(false)} onChanged={mutate} />
      </Show>
      <Show when={editing()}>
        {(plugin) => <PluginSettingsDialog plugin={plugin()} onClose={() => setEditing(null)} onSaved={mutate} />}
      </Show>
      <Show when={deleting()}>
        {(plugin) => (
          <Dialog
            title="Remove plugin?"
            onClose={() => setDeleting(null)}
            actions={
              <>
                <button class="btn" onClick={() => setDeleting(null)}>Cancel</button>
                <button class="btn danger" onClick={() => remove(plugin().id)}>Remove</button>
              </>
            }
          >
            <p class="secondary">This removes <strong>{plugin().name}</strong> from the proxy.</p>
          </Dialog>
        )}
      </Show>
    </section>
  );
}
