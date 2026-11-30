import { setTimeout as delay } from 'node:timers/promises';
import { isMap, isScalar, parseDocument, type Document } from 'yaml';
import type { InstalledPlugin, PluginList, StorePlugin } from '@shared/plugins';
import { providerLabel } from '@shared/trayValues';
import { management } from './managementClient';
import { readUserConfig } from './proxyLaunch';
import { proxy } from './proxySupervisor';
import { checkUserConfig, editUserConfig } from './userConfig';

// Allow three times the usual two-second reload, sampling four times per second.
const PLUGIN_RELOAD_TIMEOUT_MS = 6_000;
const PLUGIN_RELOAD_POLL_MS = 250;
const PLUGINS_ENABLED = ['plugins', 'enabled'];
const pluginPath = (id: string) => ['plugins', 'configs', id];

const optionalString = (value: unknown) => typeof value === 'string' && value ? value : null;

/** Copies the proxy's config while retaining comments on surviving mapping keys. */
function copyPluginConfig(doc: Document, path: string[], config: Record<string, unknown>): void {
  const map = doc.getIn(path);
  if (!isMap(map)) {
    doc.setIn(path, config);
    return;
  }
  for (const { key } of [...map.items]) {
    if (!isScalar(key) || !Object.hasOwn(config, String(key.value))) map.delete(key);
  }
  for (const [key, value] of Object.entries(config)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      copyPluginConfig(doc, [...path, key], value as Record<string, unknown>);
    } else map.set(key, value);
  }
}

export async function listPlugins(timeoutMs?: number): Promise<PluginList> {
  const { entries, cgo } = await management.plugins(timeoutMs);
  const doc = parseDocument(readUserConfig());
  return {
    supported: process.platform === 'win32' || cgo,
    plugins: entries.map((entry) => {
      const storePath = [...pluginPath(entry.id), 'store'];
      const storeValue = (key: string) => doc.errors.length ? undefined : doc.getIn([...storePath, key]);
      const loaded = entry.effective_enabled;
      return {
        id: entry.id,
        name: optionalString(entry.metadata?.name) ?? optionalString(storeValue('name')) ?? entry.id,
        version: optionalString(entry.metadata?.version) ?? optionalString(storeValue('version')),
        enabled: entry.enabled,
        loaded,
        oauthProviders: loaded
          ? entry.oauth_provider_entries?.map(({ identifier, name }) => ({ id: identifier, label: name }))
            ?? (entry.oauth_providers ?? []).map((id) => ({ id, label: providerLabel(id) }))
          : [],
      };
    }),
  };
}

export async function pluginStore(refresh: boolean): Promise<StorePlugin[]> {
  const entries = await management.pluginStore(refresh);
  return entries.map((entry) => ({
    id: entry.id,
    name: entry.name,
    description: entry.description,
    author: entry.author,
    version: entry.version,
    repository: entry.repository,
    tags: entry.tags ?? [],
    installed: entry.installed,
    updateAvailable: entry.update_available,
  }));
}

async function listAfterReload(id: string, enabled: boolean): Promise<PluginList> {
  let list = await listPlugins();
  if (proxy.attached) return list;

  const deadline = performance.now() + PLUGIN_RELOAD_TIMEOUT_MS;
  const settled = (plugin?: InstalledPlugin) => plugin?.enabled === enabled && plugin.loaded === enabled;
  while (!settled(list.plugins.find((plugin) => plugin.id === id))) {
    const requestMs = Math.floor(deadline - performance.now()) - PLUGIN_RELOAD_POLL_MS;
    if (requestMs <= 0) break;
    await delay(PLUGIN_RELOAD_POLL_MS);
    // The change is saved; a failed poll only ends the wait.
    try {
      list = await listPlugins(requestMs);
    } catch {
      break;
    }
  }
  return list;
}

export async function installPlugin(id: string): Promise<PluginList> {
  checkUserConfig();
  await management.installPlugin(id);
  const config = await management.pluginConfig(id);
  await editUserConfig((doc) => {
    doc.setIn(PLUGINS_ENABLED, true);
    copyPluginConfig(doc, pluginPath(id), config);
  });
  return listAfterReload(id, true);
}

export async function setPluginEnabled(id: string, enabled: boolean): Promise<PluginList> {
  await editUserConfig((doc) => {
    if (enabled) doc.setIn(PLUGINS_ENABLED, true);
    doc.setIn([...pluginPath(id), 'enabled'], enabled);
  });
  return listAfterReload(id, enabled);
}

export async function deletePlugin(id: string): Promise<PluginList> {
  checkUserConfig();
  await management.deletePlugin(id);
  await editUserConfig((doc) => { doc.deleteIn(pluginPath(id)); });
  return listPlugins();
}
