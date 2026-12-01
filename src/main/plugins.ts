import { setTimeout as delay } from 'node:timers/promises';
import { isMap, isScalar, parseDocument, type Document } from 'yaml';
import type { InstalledPlugin, PluginList, PluginSetting, PluginSettingValue, StorePlugin } from '@shared/plugins';
import { providerLabel } from '@shared/trayValues';
import { parseForEdit } from './apiProviders';
import { ManagementError, management } from './managementClient';
import { readUserConfig } from './proxyLaunch';
import { proxy } from './proxySupervisor';
import { checkUserConfig, editUserConfig, writeUserConfigEdit } from './userConfig';

// Allow three times the usual two-second reload, sampling four times per second.
const PLUGIN_RELOAD_TIMEOUT_MS = 6_000;
const PLUGIN_RELOAD_POLL_MS = 250;
const PLUGINS = ['plugins'];
const PLUGIN_CONFIGS = [...PLUGINS, 'configs'];
const PLUGINS_ENABLED = [...PLUGINS, 'enabled'];
const pluginPath = (id: string) => [...PLUGIN_CONFIGS, id];

/** Keys the proxy host or the store owns in a plugin's config node (fork `PluginInstanceConfig`); never plugin settings. */
const HOST_PLUGIN_KEYS = new Set(['enabled', 'priority', 'store']);

const optionalString = (value: unknown) => typeof value === 'string' && value ? value : null;

function fitsSetting(setting: PluginSetting, value: PluginSettingValue): boolean {
  switch (setting.type) {
    case 'boolean': return typeof value === 'boolean';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return Number.isInteger(value);
    case 'enum': return typeof value === 'string' && setting.options.includes(value);
    case 'string': return typeof value === 'string';
  }
}

function settingValue(value: unknown): PluginSettingValue | null {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? value : null;
}

function preparePluginEdit(doc: Document, plugin: string[], enabled: boolean): void {
  for (const path of [PLUGINS, PLUGIN_CONFIGS, plugin]) {
    if (doc.getIn(path) === null) doc.setIn(path, doc.createNode({}));
  }
  if (enabled) doc.setIn(PLUGINS_ENABLED, true);
}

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
      const path = pluginPath(entry.id);
      const configValue = (...keys: string[]) => doc.errors.length ? undefined : doc.getIn([...path, ...keys]);
      const loaded = entry.registered;
      return {
        id: entry.id,
        name: optionalString(entry.metadata?.name) ?? optionalString(configValue('store', 'name')) ?? entry.id,
        version: optionalString(entry.metadata?.version) ?? optionalString(configValue('store', 'version')),
        enabled: entry.enabled,
        loaded,
        oauthProviders: loaded
          ? entry.oauth_provider_entries?.map(({ identifier, name }) => ({ id: identifier, label: name }))
            ?? (entry.oauth_providers ?? []).map((id) => ({ id, label: providerLabel(id) }))
          : [],
        settings: (entry.config_fields ?? []).flatMap((field): PluginSetting[] => {
          const { name, type } = field;
          if (HOST_PLUGIN_KEYS.has(name)) return [];
          if (type !== 'string' && type !== 'number' && type !== 'integer' && type !== 'boolean' && type !== 'enum') return [];
          return [{
            name,
            type,
            description: field.description ?? '',
            defaultValue: settingValue(field.default),
            options: field.enum_values ?? [],
            value: settingValue(configValue(name)),
          }];
        }),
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
  const edit = (doc: Document, config: Record<string, unknown>) => {
    const path = pluginPath(id);
    preparePluginEdit(doc, path, true);
    copyPluginConfig(doc, path, config);
  };
  edit(parseForEdit(readUserConfig()), {});

  const install = () => proxy.holdConfig(async () => {
    await management.installPlugin(id);
    const config = await management.pluginConfig(id);
    writeUserConfigEdit((doc) => edit(doc, config));
  });
  try {
    await install();
  } catch (error) {
    if (!(error instanceof ManagementError) || error.code !== 'plugin_update_requires_restart') throw error;
    try {
      await editPluginEnabled(id, false);
      const { plugins } = await listAfterReload(id, false);
      const plugin = plugins.find((entry) => entry.id === id);
      if (plugin?.loaded) throw new Error(`${plugin.name} did not unload; restart the proxy to update it.`);
      await install();
    } catch (retryError) {
      await editPluginEnabled(id, true);
      throw retryError;
    }
  }
  return listAfterReload(id, true);
}

async function editPluginEnabled(id: string, enabled: boolean): Promise<void> {
  await editUserConfig((doc) => {
    const path = pluginPath(id);
    preparePluginEdit(doc, path, enabled);
    doc.setIn([...path, 'enabled'], enabled);
  });
}

export async function setPluginEnabled(id: string, enabled: boolean): Promise<PluginList> {
  await editPluginEnabled(id, enabled);
  return listAfterReload(id, enabled);
}

/** Saves values for the plugin's declared settings only; null clears one back to the plugin's default. */
export async function setPluginSettings(id: string, values: Record<string, PluginSettingValue | null>): Promise<PluginList> {
  const plugin = (await listPlugins()).plugins.find((entry) => entry.id === id);
  if (!plugin) throw new Error(`Plugin ${id} is not installed.`);
  const settings = new Map(plugin.settings.map((setting) => [setting.name, setting]));
  for (const [name, value] of Object.entries(values)) {
    const setting = settings.get(name);
    if (!setting) throw new Error(`${plugin.name} has no setting named ${name}.`);
    if (value !== null && !fitsSetting(setting, value)) throw new Error(`${plugin.name} setting ${name} must be a valid ${setting.type}.`);
  }
  await editUserConfig((doc) => {
    const path = pluginPath(id);
    preparePluginEdit(doc, path, false);
    for (const [name, value] of Object.entries(values)) {
      const key = [...path, name];
      if (value === null) doc.deleteIn(key);
      else doc.setIn(key, value);
    }
  });
  return listPlugins();
}

export async function deletePlugin(id: string): Promise<PluginList> {
  checkUserConfig();
  await management.deletePlugin(id);
  await editUserConfig((doc) => { doc.deleteIn(pluginPath(id)); });
  return listPlugins();
}
