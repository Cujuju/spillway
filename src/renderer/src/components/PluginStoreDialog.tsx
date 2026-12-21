import CheckCircle2 from 'lucide-solid/icons/circle-check';
import ExternalLink from 'lucide-solid/icons/external-link';
import LoaderCircle from 'lucide-solid/icons/loader-circle';
import RefreshCw from 'lucide-solid/icons/refresh-cw';
import Search from 'lucide-solid/icons/search';
import { createMemo, createResource, createSignal, For, Show } from 'solid-js';
import type { PluginList, StorePlugin } from '@shared/plugins';
import { type StoreView, storeViews } from '@/lib/pluginStoreViews';
import { Dialog, Notice } from './ui';

const ICON_PX = 14;

const matches = (p: StorePlugin, query: string) =>
  [p.name, p.id, p.description, p.author, ...p.tags].some((text) => text.toLowerCase().includes(query));

/** The proxy's plugin store: search, then install or update one plugin at a time. */
export function PluginStoreDialog(props: { onClose: () => void; onChanged: (list: PluginList) => void }) {
  // An object source: createResource skips a falsy one, and each new object fetches again.
  const [source, setSource] = createSignal({ refresh: false });
  const [store] = createResource(source, (s) => window.api.pluginStore(s.refresh));
  const [query, setQuery] = createSignal('');
  const [busy, setBusy] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [viewId, setViewId] = createSignal<string | null>(null);
  // Reading an errored resource throws, which would unmount the app.
  const all = createMemo(() => store.error ? [] : store.latest ?? []);
  const views = createMemo(() => storeViews(all()));
  // No choice yet, or a tag a refresh removed: All.
  const view = createMemo(() => [...views().status, ...views().tags].find((v) => v.id === viewId()) ?? views().all);
  const shown = createMemo(() => {
    const q = query().trim().toLowerCase();
    const inView = all().filter(view().includes);
    return q ? inView.filter((p) => matches(p, q)) : inView;
  });
  const navButton = (v: StoreView) => (
    <button class="nav-btn" classList={{ active: view().id === v.id }} aria-current={view().id === v.id ? 'true' : undefined} onClick={() => setViewId(v.id)}>
      <span class="plugin-store-nav-label">{v.label}</span>
      <span class="muted tabular">{v.count}</span>
    </button>
  );

  const install = async (p: StorePlugin) => {
    setBusy(p.id);
    setError(null);
    try {
      props.onChanged(await window.api.installPlugin(p.id));
      setSource({ refresh: false });
    } catch (e) {
      setError(`${p.name}: ${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog title="Plugin store" class="plugin-store-dialog" onClose={props.onClose} actions={<button class="btn" onClick={props.onClose}>Done</button>}>
      <p class="secondary">Plugins run native code inside the proxy. Install only plugins you trust; each links its source repository.</p>
      <div class="toolbar">
        <label class="search">
          <Search size={ICON_PX} />
          <input placeholder="Search plugins" value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
        </label>
        <button class="btn ghost icon-btn" title="Check the store again" aria-label="Check the store again" disabled={store.loading} onClick={() => setSource({ refresh: true })}>
          <RefreshCw size={ICON_PX} class={store.loading ? 'spin' : undefined} />
        </button>
      </div>
      <Show when={error()}>
        <Notice tone="error">{error()}</Notice>
      </Show>
      <Show when={store.error as Error | undefined}>
        {(err) => <Notice tone="error">{err().message}</Notice>}
      </Show>
      <div class="plugin-store">
        <nav class="plugin-store-nav" aria-label="Plugin categories">
          <For each={views().status}>{navButton}</For>
          <Show when={views().tags.length > 0}>
            <div class="plugin-store-nav-heading muted">Tags</div>
          </Show>
          <For each={views().tags}>{navButton}</For>
        </nav>
        <div class="plugin-store-list">
          <For each={shown()} fallback={<div class="muted plugin-store-empty">{store.loading ? 'Loading the store…' : 'No plugins match.'}</div>}>
            {(p) => (
              <div class="plugin-store-row">
                <div class="plugin-store-text">
                  <div class="plugin-store-title">
                    <strong class="plugin-store-name">{p.name}</strong>
                    <span class="muted tabular">{p.version}</span>
                  </div>
                  <span class="secondary">{p.description}</span>
                  <div class="row wrap">
                    <span class="muted">{p.author}</span>
                    <For each={p.tags}>{(tag) => <span class="badge compact">{tag}</span>}</For>
                  </div>
                </div>
                <button class="btn ghost icon-btn" title={`Open ${p.repository}`} aria-label={`Open ${p.name}'s repository`} onClick={() => void window.api.openExternal(p.repository)}>
                  <ExternalLink size={ICON_PX} />
                </button>
                <Show
                  when={p.installed && !p.updateAvailable}
                  fallback={
                    <button class="btn" disabled={busy() !== null} onClick={() => void install(p)}>
                      <Show when={busy() === p.id}><LoaderCircle size={ICON_PX} class="spin" /></Show>
                      {p.installed ? 'Update' : 'Install'}
                    </button>
                  }
                >
                  <span class="row muted nowrap"><CheckCircle2 size={ICON_PX} /> Installed</span>
                </Show>
              </div>
            )}
          </For>
        </div>
      </div>
    </Dialog>
  );
}
