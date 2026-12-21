import CheckCircle2 from 'lucide-solid/icons/circle-check';
import ExternalLink from 'lucide-solid/icons/external-link';
import LoaderCircle from 'lucide-solid/icons/loader-circle';
import RefreshCw from 'lucide-solid/icons/refresh-cw';
import Search from 'lucide-solid/icons/search';
import ShieldAlert from 'lucide-solid/icons/shield-alert';
import { createEffect, createMemo, createResource, createSignal, For, on, Show } from 'solid-js';
import type { PluginList, StorePlugin } from '@shared/plugins';
import { type StatusViewId, type StoreView, storeViews, tagViewId } from '@/lib/pluginStoreViews';
import { Dialog, Notice } from './ui';

const ICON_PX = 14;

/** Per status view, what an empty list means. Tag views always hold at least one plugin. */
const NO_PLUGINS = 'The store lists no plugins.';
const EMPTY_STATUS = new Map<string, string>([
  ['installed', 'No store plugins are installed.'],
  ['updates', 'Installed plugins are up to date.'],
] satisfies [StatusViewId, string][]);

const matches = (p: StorePlugin, query: string) =>
  [p.name, p.id, p.description, p.author, ...p.tags].some((text) => text.toLowerCase().includes(query));

/** The proxy's plugin store: browse by status or tag, search, then install or update one plugin at a time. */
export function PluginStoreDialog(props: { onClose: () => void; onChanged: (list: PluginList) => void }) {
  let list!: HTMLDivElement;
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
  const tagViewIds = createMemo(() => new Set(views().tags.map((v) => v.id)));
  // No choice yet, or a tag a refresh removed: All.
  const view = createMemo(() => [...views().status, ...views().tags].find((v) => v.id === viewId()) ?? views().all);
  const shown = createMemo(() => {
    const q = query().trim().toLowerCase();
    const inView = all().filter(view().includes);
    return q ? inView.filter((p) => matches(p, q)) : inView;
  });
  createEffect(on(() => view().id, () => { list.scrollTop = 0; }, { defer: true }));

  const empty = () => {
    if (store.loading) return 'Loading the store…';
    const q = query().trim();
    if (q) return view().id === views().all.id ? `No plugins match “${q}”.` : `Nothing in ${view().label} matches “${q}”.`;
    return EMPTY_STATUS.get(view().id) ?? NO_PLUGINS;
  };

  const navButton = (v: StoreView) => (
    <button class="nav-btn" classList={{ active: view().id === v.id }} aria-current={view().id === v.id ? 'true' : undefined} onClick={() => setViewId(v.id)}>
      <span class="plugin-store-nav-label">{v.label}</span>
      <span class="plugin-store-count tabular">{v.count}</span>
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
      <p class="dialog-sub">
        <ShieldAlert size={ICON_PX} aria-hidden="true" />
        <span class="dialog-sub-text">Plugins run native code inside the proxy. Install only ones you trust, after checking their source.</span>
      </p>
      <div class="plugin-store">
        <nav class="sectioned-nav plugin-store-nav" aria-label="Plugin categories">
          <div class="sidebar-group">Plugins</div>
          <For each={views().status}>{navButton}</For>
          <Show when={views().tags.length > 0}>
            <div class="sidebar-group">Tags</div>
          </Show>
          <For each={views().tags}>{navButton}</For>
        </nav>
        <div class="plugin-store-main">
          <div class="toolbar">
            <label class="search">
              <Search size={ICON_PX} />
              <input placeholder="Search plugins" aria-label="Search plugins" value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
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
          <div class="plugin-store-list" ref={list}>
            <For each={shown()} fallback={<div class="muted plugin-store-empty">{empty()}</div>}>
              {(p) => (
                <article class="plugin-store-row">
                  <div class="plugin-store-text">
                    <div class="plugin-store-title">
                      <strong class="plugin-store-name">{p.name}</strong>
                      <span class="muted tabular">{p.version}</span>
                    </div>
                    <p class="secondary">{p.description}</p>
                    <div class="plugin-store-meta">
                      <span class="muted">{p.author}</span>
                      <For each={p.tags}>
                        {(tag) => (
                          <Show when={tagViewIds().has(tagViewId(tag))} fallback={<span class="badge compact">{tag}</span>}>
                            <button type="button" class="badge compact" title={`Show ${tag} plugins`} onClick={() => setViewId(tagViewId(tag))}>{tag}</button>
                          </Show>
                        )}
                      </For>
                    </div>
                  </div>
                  <div class="plugin-store-actions">
                    <button class="btn ghost icon-btn" title={`Open ${p.repository}`} aria-label={`Open ${p.name}'s repository`} onClick={() => void window.api.openExternal(p.repository)}>
                      <ExternalLink size={ICON_PX} />
                    </button>
                    <Show
                      when={p.installed && !p.updateAvailable}
                      fallback={
                        <button class="btn plugin-store-install" classList={{ primary: p.updateAvailable }} disabled={busy() !== null} onClick={() => void install(p)}>
                          <Show when={busy() === p.id}><LoaderCircle size={ICON_PX} class="spin" /></Show>
                          {p.installed ? 'Update' : 'Install'}
                        </button>
                      }
                    >
                      <span class="plugin-store-install plugin-store-installed"><CheckCircle2 size={ICON_PX} /> Installed</span>
                    </Show>
                  </div>
                </article>
              )}
            </For>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
