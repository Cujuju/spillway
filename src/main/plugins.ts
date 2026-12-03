import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { isCollection, isMap, isScalar, parse as parseYaml, parseDocument, stringify as stringifyYaml, type Document } from 'yaml';
import type { PluginList, PluginSetting, PluginSettingsResult, PluginSettingType, PluginSettingValue, StorePlugin } from '@shared/plugins';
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
type PluginListing = Awaited<ReturnType<typeof management.plugins>>;
type PluginListWithGeneration = Awaited<ReturnType<typeof listPluginsWithGeneration>>;

/**
 * Per plugin, the config generation before a settings write whose reload went unseen (apply or poll failed,
 * or timed out). Any later generation settles it: that reload read the file.
 */
const unseenReloads = new Map<string, number | null>();

/** Keys the proxy host or the store owns in a plugin's config node (fork `PluginInstanceConfig`); never plugin settings. */
const HOST_PLUGIN_KEYS = new Set(['enabled', 'priority', 'store']);

const optionalString = (value: unknown) => typeof value === 'string' && value ? value : null;

const SETTING_TYPES: ReadonlySet<string> = new Set<PluginSettingType>(['string', 'number', 'integer', 'boolean', 'enum', 'array', 'object']);
const isSettingType = (type: string): type is PluginSettingType => SETTING_TYPES.has(type);
const isStructured = (type: PluginSettingType) => type === 'array' || type === 'object';

/** Array and object settings travel as YAML text; null when unset. */
const structuredText = (value: unknown) => value === undefined || value === null ? null : stringifyYaml(value).trimEnd();

/** The value to write for a setting, or undefined when it doesn't fit the declared type. */
function settingWrite(setting: PluginSetting, value: PluginSettingValue): unknown {
  switch (setting.type) {
    case 'boolean': return typeof value === 'boolean' ? value : undefined;
    case 'number': return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    case 'integer': return Number.isInteger(value) ? value : undefined;
    case 'enum': return typeof value === 'string' && setting.options.includes(value) ? value : undefined;
    case 'string': return typeof value === 'string' ? value : undefined;
    case 'array':
    case 'object': {
      if (typeof value !== 'string') return undefined;
      let parsed: unknown;
      try { parsed = parseYaml(value); } catch { return undefined; }
      const isArray = Array.isArray(parsed);
      const fits = setting.type === 'array' ? isArray : parsed !== null && typeof parsed === 'object' && !isArray;
      return fits ? parsed : undefined;
    }
  }
}

function settingValue(type: PluginSettingType, value: unknown): PluginSettingValue | null {
  if (isStructured(type)) return structuredText(value);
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
  return (await listPluginsWithGeneration(timeoutMs)).list;
}

async function listPluginsWithGeneration(timeoutMs?: number) {
  const listing = await management.plugins(timeoutMs);
  return { list: pluginList(listing, parseDocument(readUserConfig())), configGeneration: listing.configGeneration };
}

function pluginList({ entries, cgo }: PluginListing, doc: Document): PluginList {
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
        configError: optionalString(entry.config_error),
        oauthProviders: loaded
          ? entry.oauth_provider_entries?.map(({ identifier, name }) => ({ id: identifier, label: name }))
            ?? (entry.oauth_providers ?? []).map((id) => ({ id, label: providerLabel(id) }))
          : [],
        settings: (entry.config_fields ?? []).flatMap((field): PluginSetting[] => {
          const { name, type } = field;
          if (HOST_PLUGIN_KEYS.has(name)) return [];
          if (!isSettingType(type)) return [];
          const saved = configValue(name);
          return [{
            name,
            type,
            description: field.description ?? '',
            defaultValue: settingValue(type, field.default),
            options: field.enum_values ?? [],
            value: settingValue(type, isCollection(saved) ? saved.toJSON() : saved),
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
  const initial = await listPluginsWithGeneration();
  if (proxy.attached) return initial.list;
  const { list } = await pollPlugins(initial, ({ list: current }) => {
    const plugin = current.plugins.find((entry) => entry.id === id);
    return plugin?.enabled === enabled && plugin.loaded === enabled;
  });
  return list;
}

/** Polls until `done`; `confirmed` is false when the deadline or a failed poll ended the wait first. */
async function pollPlugins(initial: PluginListWithGeneration, done: (listing: PluginListWithGeneration) => boolean): Promise<PluginSettingsResult> {
  let listing = initial;
  const deadline = performance.now() + PLUGIN_RELOAD_TIMEOUT_MS;
  while (!done(listing)) {
    const requestMs = Math.floor(deadline - performance.now()) - PLUGIN_RELOAD_POLL_MS;
    if (requestMs <= 0) return { list: listing.list, confirmed: false };
    await delay(PLUGIN_RELOAD_POLL_MS);
    // The change is saved; a failed poll only ends the wait.
    try {
      listing = await listPluginsWithGeneration(requestMs);
    } catch {
      return { list: listing.list, confirmed: false };
    }
  }
  return { list: listing.list, confirmed: true };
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

/** Whether config.user.yaml already holds `write` at `key`, so writing it would change nothing. */
function isSaved(doc: Document, key: string[], write: unknown): boolean {
  if (doc.errors.length) return false;
  const node = doc.getIn(key);
  const saved = isCollection(node) ? node.toJSON() : node;
  return write === null ? saved === undefined : isDeepStrictEqual(write, saved);
}

/** Saves values for the plugin's declared settings only; null clears one back to the plugin's default. */
export async function setPluginSettings(id: string, values: Record<string, PluginSettingValue | null>): Promise<PluginSettingsResult> {
  // The validating listing also supplies the fallback if the reload cannot be confirmed.
  const listing = await management.plugins();
  const current = parseDocument(readUserConfig());
  const plugin = pluginList(listing, current).plugins.find((entry) => entry.id === id);
  if (!plugin) throw new Error(`Plugin ${id} is not installed.`);
  const { configGeneration } = listing;
  const unseenFrom = unseenReloads.get(id);
  if (unseenFrom !== undefined && configGeneration !== null && configGeneration !== unseenFrom) unseenReloads.delete(id);
  const unseen = unseenReloads.has(id);
  const path = pluginPath(id);
  const settings = new Map(plugin.settings.map((setting) => [setting.name, setting]));
  const writes = Object.entries(values).flatMap(([name, value]) => {
    const setting = settings.get(name);
    if (!setting) throw new Error(`${plugin.name} has no setting named ${name}.`);
    const write = value === null ? null : settingWrite(setting, value);
    if (write === undefined) throw new Error(`${plugin.name} setting ${name} must be a valid ${setting.type}.`);
    // A respelling such as 0500 for 500 changes nothing, and the proxy would not reload for it.
    // While a write is unseen, rewriting re-applies it, in case its apply failed.
    return !unseen && isSaved(current, [...path, name], write) ? [] : [[name, write] as const];
  });
  // Nothing to save means no reload to wait for; an unseen earlier write stays unconfirmed.
  if (writes.length === 0) return { list: pluginList(listing, current), confirmed: !unseen };
  const doc = await editUserConfig((edit) => {
    preparePluginEdit(edit, path, false);
    for (const [name, write] of writes) {
      const key = [...path, name];
      if (write === null) edit.deleteIn(key);
      // A plain scalar updates the existing node in place, keeping its comment.
      else edit.setIn(key, typeof write === 'object' ? edit.createNode(write) : write);
    }
  }, () => unseenReloads.set(id, configGeneration));
  const list = pluginList(listing, doc);
  if (configGeneration === null) return { list, confirmed: false };
  const result = await pollPlugins({ list, configGeneration }, ({ configGeneration: now }) => now !== null && now !== configGeneration);
  if (result.confirmed) unseenReloads.delete(id);
  return result;
}

export async function deletePlugin(id: string): Promise<PluginList> {
  checkUserConfig();
  await management.deletePlugin(id);
  await editUserConfig((doc) => { doc.deleteIn(pluginPath(id)); });
  return listPlugins();
}
