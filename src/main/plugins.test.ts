import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import type { PluginSettingValue } from '@shared/plugins';
import { management } from './managementClient';
import { deletePlugin, installPlugin, listPlugins, setPluginEnabled, setPluginSettings } from './plugins';

const fixture = vi.hoisted(() => ({
  yaml: '',
  attached: true,
  applyConfig: vi.fn(),
}));
vi.mock('./proxyLaunch', () => ({
  ensureUserConfigFile: vi.fn(),
  readUserConfig: () => fixture.yaml,
  writeUserConfig: (yaml: string) => { fixture.yaml = yaml; },
}));
vi.mock('./proxySupervisor', () => ({
  proxy: {
    get attached() { return fixture.attached; },
    isRunning: () => true,
    applyConfig: fixture.applyConfig,
    holdConfig: async <T>(run: () => Promise<T>) => {
      const result = await run();
      await fixture.applyConfig();
      return result;
    },
  },
}));

const ENDPOINT = 'http://127.0.0.1:8317';
const BASE = `${ENDPOINT}/v8/management`;
const fetch = vi.fn<typeof globalThis.fetch>();
const plugin = (enabled: boolean, registered: boolean) => ({ id: 'gemini-cli', enabled, registered, effective_enabled: enabled && registered });
const listing = (plugins: object[], support = '0', configGeneration?: number) => Response.json({ plugins, config_generation: configGeneration }, { headers: { 'X-CPA-SUPPORT-PLUGIN': support } });
// `priority` is host-owned, so listings hide it and saves refuse it.
const withFields = { ...plugin(true, true), config_fields: [
  { name: 'log-level', type: 'enum', default: 'info', enum_values: ['info', 'debug'] },
  { name: 'max-entries', type: 'integer', default: 100 }, { name: 'priority', type: 'integer', default: 0 },
  { name: 'filters', type: 'array', default: [] }, { name: 'routes', type: 'object' },
] };
const requests = () => fetch.mock.calls.map(([url, options]) => `${options?.method} ${String(url).slice(BASE.length)}`);
const restartRequired = () => Response.json({
  error: 'plugin_update_requires_restart',
  message: 'loaded plugin cannot be overwritten while the server is running',
}, { status: 409 });

beforeEach(() => {
  fixture.yaml = '# Keep my comments\nrouting:\n  strategy: soonest-reset\n';
  fixture.attached = true;
  fixture.applyConfig.mockClear();
  fetch.mockReset();
  vi.stubGlobal('fetch', fetch);
  management.configure(ENDPOINT, 'test-management');
});
afterEach(() => vi.unstubAllGlobals());

it('copies the installed config, enables plugins and waits for a supervised reload', async () => {
  fixture.attached = false;
  fixture.yaml += `plugins:
  enabled: false # Global switch
  configs:
    gemini-cli:
      enabled: false # Plugin switch
      store:
        name: Old name # Manifest name
        version: 0.1.0
      stale: true
    other:
      enabled: false # Other plugin
`;
  const config = { enabled: true, store: { name: 'Gemini CLI', version: '1.0.0', repository: 'https://example.com/gemini-cli' } };
  fetch.mockResolvedValueOnce(Response.json({ status: 'installed' }))
    .mockResolvedValueOnce(Response.json(config))
    .mockResolvedValueOnce(listing([plugin(true, false)]))
    .mockResolvedValueOnce(listing([plugin(true, true)]));

  expect((await installPlugin('gemini-cli')).plugins).toEqual([
    { id: 'gemini-cli', name: 'Gemini CLI', version: '1.0.0', enabled: true, loaded: true, configError: null, oauthProviders: [], settings: [] },
  ]);
  expect(requests()).toEqual([
    'POST /plugins/store/gemini-cli/install', 'GET /config/plugins/configs/gemini-cli', 'GET /plugins', 'GET /plugins',
  ]);
  expect(parse(fixture.yaml)).toEqual({
    routing: { strategy: 'soonest-reset' },
    plugins: { enabled: true, configs: { 'gemini-cli': config, other: { enabled: false } } },
  });
  for (const comment of ['Keep my comments', 'Global switch', 'Plugin switch', 'Manifest name', 'Other plugin']) {
    expect(fixture.yaml).toContain(`# ${comment}`);
  }
  expect(fixture.applyConfig).toHaveBeenCalledOnce();
});

it('disables a loaded plugin and retries once after the host unloads it', async () => {
  fixture.attached = false;
  fixture.yaml += 'plugins:\n  enabled: true\n  configs:\n    gemini-cli:\n';
  const config = { enabled: true, store: { name: 'Gemini CLI', version: '1.0.0' } };
  fetch.mockResolvedValueOnce(restartRequired())
    .mockImplementationOnce(async () => {
      expect(parse(fixture.yaml).plugins.configs['gemini-cli'].enabled).toBe(false);
      return listing([plugin(false, true)]);
    })
    .mockResolvedValueOnce(listing([plugin(false, false)]))
    .mockResolvedValueOnce(Response.json({ status: 'installed' }))
    .mockResolvedValueOnce(Response.json(config))
    .mockResolvedValueOnce(listing([plugin(true, true)]));

  expect((await installPlugin('gemini-cli')).plugins[0]).toMatchObject({ enabled: true, loaded: true });
  expect(requests()).toEqual([
    'POST /plugins/store/gemini-cli/install', 'GET /plugins', 'GET /plugins',
    'POST /plugins/store/gemini-cli/install', 'GET /config/plugins/configs/gemini-cli', 'GET /plugins',
  ]);
  expect(parse(fixture.yaml).plugins.configs['gemini-cli']).toEqual(config);
});

it('restores the plugin when applying the temporary disable fails', async () => {
  fixture.attached = false;
  fixture.yaml += 'plugins:\n  enabled: true\n  configs:\n    gemini-cli:\n      enabled: true\n';
  const applyError = new Error('Disable apply failed');
  fetch.mockResolvedValueOnce(restartRequired());
  fixture.applyConfig.mockRejectedValueOnce(applyError);

  await expect(installPlugin('gemini-cli')).rejects.toBe(applyError);
  expect(parse(fixture.yaml).plugins.configs['gemini-cli'].enabled).toBe(true);
});

it('restores the plugin without retrying if it stays registered through the reload wait', async () => {
  fixture.attached = false;
  fetch.mockResolvedValueOnce(restartRequired())
    .mockResolvedValueOnce(listing([{ ...plugin(false, true), metadata: { name: 'Gemini CLI' } }]))
    .mockRejectedValueOnce(new Error('Reload poll failed'));

  await expect(installPlugin('gemini-cli')).rejects.toThrow('Gemini CLI did not unload; restart the proxy to update it.');
  expect(requests()).toEqual(['POST /plugins/store/gemini-cli/install', 'GET /plugins', 'GET /plugins']);
  expect(parse(fixture.yaml).plugins.configs['gemini-cli'].enabled).toBe(true);
});

it('restores the plugin and propagates the error when the retry fails', async () => {
  fixture.attached = false;
  const retryError = new Error('Retry failed');
  fetch.mockResolvedValueOnce(restartRequired())
    .mockResolvedValueOnce(listing([plugin(false, false)]))
    .mockRejectedValueOnce(retryError);

  await expect(installPlugin('gemini-cli')).rejects.toBe(retryError);
  expect(requests()).toEqual(['POST /plugins/store/gemini-cli/install', 'GET /plugins', 'POST /plugins/store/gemini-cli/install']);
  expect(parse(fixture.yaml).plugins.configs['gemini-cli'].enabled).toBe(true);
});

it.each(['plugins:\n', 'plugins:\n  configs:\n'])('records the installed plugin with a null mapping in %j', async (yaml) => {
  fixture.yaml += yaml;
  const config = { enabled: true, store: { name: 'Gemini CLI' } };
  fetch.mockResolvedValueOnce(Response.json({ status: 'installed' }))
    .mockResolvedValueOnce(Response.json(config))
    .mockResolvedValueOnce(listing([plugin(true, true)]));

  await installPlugin('gemini-cli');
  expect(parse(fixture.yaml).plugins).toEqual({ enabled: true, configs: { 'gemini-cli': config } });
});

it('refuses install before posting when the plugins node cannot be edited', async () => {
  fixture.yaml += 'plugins: [1]\n';
  await expect(installPlugin('gemini-cli')).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it('creates an enabled entry and disables it without removing other settings', async () => {
  fetch.mockResolvedValueOnce(listing([plugin(true, true)])).mockResolvedValueOnce(listing([plugin(false, false)]));

  await setPluginEnabled('gemini-cli', true);
  expect(parse(fixture.yaml).plugins).toEqual({ enabled: true, configs: { 'gemini-cli': { enabled: true } } });

  fixture.yaml = fixture.yaml.replace('gemini-cli:\n      enabled: true', 'gemini-cli:\n      enabled: true # Plugin switch\n      store:\n        version: 1.0.0');
  await setPluginEnabled('gemini-cli', false);
  expect(parse(fixture.yaml).plugins).toEqual({
    enabled: true, configs: { 'gemini-cli': { enabled: false, store: { version: '1.0.0' } } },
  });
  expect(fixture.yaml).toContain('enabled: false # Plugin switch');
  expect(requests()).toEqual(['GET /plugins', 'GET /plugins']);
  expect(fixture.applyConfig).toHaveBeenCalledTimes(2);
});

it('waits for the proxy to report a disabled entry before returning', async () => {
  fixture.attached = false;
  fetch.mockResolvedValueOnce(listing([plugin(true, false)])).mockResolvedValueOnce(listing([plugin(false, false)]));
  expect((await setPluginEnabled('gemini-cli', false)).plugins[0]).toMatchObject({ enabled: false, loaded: false });
  expect(requests()).toEqual(['GET /plugins', 'GET /plugins']);
});

const FILTERS_YAML = '- /health\n- /metrics';
it.each([[true, true], [false, true], [false, false]])('saves and clears settings (attached: %s, reports generation: %s)', async (attached, reportsGeneration) => {
  fixture.attached = attached;
  fixture.yaml += `plugins:
  enabled: true # Global switch
  configs:
    gemini-cli:
      enabled: true # Plugin switch
      store: { version: 1.0.0 } # Store metadata
      log-level: info # Audit log level
      max-entries: 500
`;
  const generation = 0;
  const configError = 'routes must include a default route';
  fetch.mockResolvedValueOnce(listing([withFields], undefined, reportsGeneration ? generation : undefined));
  if (reportsGeneration) fetch.mockResolvedValueOnce(listing([withFields], undefined, generation))
    .mockResolvedValueOnce(listing([{ ...withFields, config_error: configError }], undefined, generation + 1));
  const saved = await setPluginSettings('gemini-cli', { 'log-level': 'debug', 'max-entries': null, filters: FILTERS_YAML, routes: '{ a: 1 }' });
  expect(parse(fixture.yaml).plugins).toEqual({ enabled: true, configs: {
    'gemini-cli': { enabled: true, store: { version: '1.0.0' }, 'log-level': 'debug', filters: ['/health', '/metrics'], routes: { a: 1 } },
  } });
  expect(saved.plugins[0]?.settings.map((s) => s.value)).toEqual(['debug', null, FILTERS_YAML, 'a: 1']);
  expect(saved.plugins[0]?.configError).toBe(reportsGeneration ? configError : null);
  for (const comment of ['Keep my comments', 'Global switch', 'Plugin switch', 'Store metadata', 'Audit log level']) expect(fixture.yaml).toContain(`# ${comment}`);
  expect(fixture.applyConfig).toHaveBeenCalledOnce();
  expect(requests()).toEqual(reportsGeneration ? ['GET /plugins', 'GET /plugins', 'GET /plugins'] : ['GET /plugins']);
});

it('hides host-owned keys and refuses undeclared, host-owned or mistyped values without writing', async () => {
  fetch.mockImplementation(async () => listing([withFields]));
  const before = fixture.yaml;
  expect((await listPlugins()).plugins[0]?.settings.map((s) => s.name)).toEqual(['log-level', 'max-entries', 'filters', 'routes']);
  const refused: Record<string, PluginSettingValue>[] = [{ priority: 5 }, { enabled: false }, { unknown: 'x' }, { 'log-level': 'verbose' }, { 'max-entries': 1.5 }, { 'max-entries': '5' },
    { filters: 'a: 1' }, { filters: '[unclosed' }, { routes: '[1]' }, { routes: 3 }];
  for (const values of refused) await expect(setPluginSettings('gemini-cli', values)).rejects.toThrow();
  fetch.mockImplementation(async () => listing([withFields], undefined, 0)); await setPluginSettings('gemini-cli', {});
  await expect(setPluginSettings('missing', {})).rejects.toThrow('not installed');
  expect(fixture.yaml).toBe(before);
  expect(fixture.applyConfig).not.toHaveBeenCalled();
});

it('deletes the plugin through management and removes its user config entry', async () => {
  fixture.yaml += `plugins:
  enabled: true
  configs:
    gemini-cli: { enabled: true }
    other: { enabled: false } # Keep this plugin
`;
  fetch.mockResolvedValueOnce(Response.json({ status: 'deleted' })).mockResolvedValueOnce(listing([]));
  expect((await deletePlugin('gemini-cli')).plugins).toEqual([]);
  expect(requests()).toEqual(['DELETE /plugins/gemini-cli', 'GET /plugins']);
  expect(parse(fixture.yaml).plugins).toEqual({ enabled: true, configs: { other: { enabled: false } } });
  expect(fixture.yaml).toContain('# Keep this plugin');
  expect(fixture.applyConfig).toHaveBeenCalledOnce();
});

it('refuses install and delete before calling the proxy when config.user.yaml is malformed', async () => {
  fixture.yaml = 'plugins: [unclosed\n';
  await expect(installPlugin('gemini-cli')).rejects.toThrow('Fix config.user.yaml first');
  await expect(deletePlugin('gemini-cli')).rejects.toThrow('Fix config.user.yaml first');
  expect(fetch).not.toHaveBeenCalled();
});

it('prefers loaded metadata and returns OAuth providers only for loaded plugins', async () => {
  fixture.yaml += `plugins:
  configs:
    gemini-cli:
      store: { name: Store Gemini, version: 0.1.0 }
    audit:
      store: { name: Request Audit, version: 1.0.0 }
`;
  fetch.mockResolvedValueOnce(listing([
    { ...plugin(true, true), metadata: { name: 'Gemini plugin', version: '2.0.0' }, oauth_provider_entries: [{ identifier: 'gemini-cli', name: 'Gemini sign-in' }], oauth_providers: ['ignored'] },
    { id: 'audit', enabled: false, registered: false, effective_enabled: false, oauth_providers: ['hidden'] },
    { id: 'fallback', enabled: true, registered: true, effective_enabled: true, oauth_providers: ['gemini-cli'] },
  ]));
  expect((await listPlugins()).plugins).toEqual([
    { id: 'gemini-cli', name: 'Gemini plugin', version: '2.0.0', enabled: true, loaded: true, configError: null, oauthProviders: [{ id: 'gemini-cli', label: 'Gemini sign-in' }], settings: [] },
    { id: 'audit', name: 'Request Audit', version: '1.0.0', enabled: false, loaded: false, configError: null, oauthProviders: [], settings: [] },
    { id: 'fallback', name: 'fallback', version: null, enabled: true, loaded: true, configError: null, oauthProviders: [{ id: 'gemini-cli', label: 'Gemini CLI' }], settings: [] },
  ]);
});

it('maps declared plugin settings with current values and omits unknown types', async () => {
  fixture.yaml += 'plugins:\n  configs:\n    gemini-cli: { log-level: debug, max-entries: 0, include-bodies: false, label: { nested: value }, filters: [a] }\n';
  fetch.mockResolvedValueOnce(listing([{ ...plugin(true, true), config_fields: [
    { name: 'log-level', type: 'enum', default: 'info', enum_values: ['info', 'debug'], description: 'Audit log level.' },
    { name: 'max-entries', type: 'integer', enum_values: null },
    { name: 'include-bodies', type: 'boolean', default: true },
    { name: 'sample-rate', type: 'number', default: [1] },
    { name: 'label', type: 'string', default: '' },
    { name: 'filters', type: 'array', default: [] }, { name: 'color', type: 'rgb' },
  ] }]));
  expect((await listPlugins()).plugins[0]?.settings).toEqual([
    { name: 'log-level', type: 'enum', defaultValue: 'info', options: ['info', 'debug'], description: 'Audit log level.', value: 'debug' },
    { name: 'max-entries', type: 'integer', defaultValue: null, options: [], description: '', value: 0 },
    { name: 'include-bodies', type: 'boolean', defaultValue: true, options: [], description: '', value: false },
    { name: 'sample-rate', type: 'number', defaultValue: null, options: [], description: '', value: null },
    { name: 'label', type: 'string', defaultValue: '', options: [], description: '', value: null },
    { name: 'filters', type: 'array', defaultValue: '[]', options: [], description: '', value: '- a' },
  ]);
});

it.each([
  { platform: 'win32', header: '0', supported: true },
  { platform: 'linux', header: '1', supported: true },
  { platform: 'linux', header: '0', supported: false },
])('reports support on $platform with header $header', async ({ platform, header, supported }) => {
  vi.stubGlobal('process', { ...process, platform });
  fetch.mockResolvedValueOnce(listing([], header));
  expect((await listPlugins()).supported).toBe(supported);
});
