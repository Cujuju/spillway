import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import type { PluginSettingValue } from '@shared/plugins';

// Fresh modules per test: plugins.ts remembers unseen reloads across calls.
let listPlugins: typeof import('./plugins').listPlugins;
let setPluginSettings: typeof import('./plugins').setPluginSettings;

const fixture = vi.hoisted(() => ({
  yaml: '',
  writeError: null as Error | null,
  attached: true,
  applyConfig: vi.fn(),
}));
vi.mock('./proxyLaunch', () => ({
  ensureUserConfigFile: vi.fn(),
  readUserConfig: () => fixture.yaml,
  writeUserConfig: (yaml: string) => {
    if (fixture.writeError) throw fixture.writeError;
    fixture.yaml = yaml;
  },
}));
vi.mock('./proxySupervisor', () => ({
  proxy: {
    get attached() { return fixture.attached; },
    isRunning: () => true,
    applyConfig: fixture.applyConfig,
  },
}));

const ENDPOINT = 'http://127.0.0.1:8317';
const BASE = `${ENDPOINT}/v8/management`;
const fetch = vi.fn<typeof globalThis.fetch>();
const listing = (plugins: object[], configGeneration?: number) => Response.json({ plugins, config_generation: configGeneration });
// `priority` is host-owned, so listings hide it and saves refuse it.
const withFields = { id: 'gemini-cli', enabled: true, registered: true, effective_enabled: true, config_fields: [
  { name: 'log-level', type: 'enum', default: 'info', enum_values: ['info', 'debug'] },
  { name: 'max-entries', type: 'integer', default: 100 }, { name: 'priority', type: 'integer', default: 0 },
  { name: 'filters', type: 'array', default: [] }, { name: 'routes', type: 'object' },
] };
const requests = () => fetch.mock.calls.map(([url, options]) => `${options?.method} ${String(url).slice(BASE.length)}`);
const SAVED_YAML = `plugins:
  enabled: true # Global switch
  configs:
    gemini-cli:
      enabled: true # Plugin switch
      store: { version: 1.0.0 } # Store metadata
      log-level: info # Audit log level
      max-entries: 500
      filters: [/health]
`;
const GENERATION = 0;

beforeEach(async () => {
  fixture.yaml = '# Keep my comments\nrouting:\n  strategy: soonest-reset\n';
  fixture.writeError = null;
  fixture.attached = true;
  fixture.applyConfig.mockReset();
  fetch.mockReset();
  vi.stubGlobal('fetch', fetch);
  vi.resetModules();
  ({ listPlugins, setPluginSettings } = await import('./plugins'));
  (await import('./managementClient')).management.configure(ENDPOINT, 'test-management');
});
afterEach(() => vi.unstubAllGlobals());

const FILTERS_YAML = '- /health\n- /metrics';
it.each([[true, true], [false, true], [false, false]])('saves and clears settings (attached: %s, reports generation: %s)', async (attached, reportsGeneration) => {
  fixture.attached = attached;
  fixture.yaml += SAVED_YAML;
  const configError = 'routes must include a default route';
  fetch.mockResolvedValueOnce(listing([withFields], reportsGeneration ? GENERATION : undefined));
  if (reportsGeneration) fetch.mockResolvedValueOnce(listing([withFields], GENERATION))
    .mockResolvedValueOnce(listing([{ ...withFields, config_error: configError }], GENERATION + 1));
  const { list, confirmed } = await setPluginSettings('gemini-cli', { 'log-level': 'debug', 'max-entries': null, filters: FILTERS_YAML, routes: '{ a: 1 }' });
  expect(parse(fixture.yaml).plugins).toEqual({ enabled: true, configs: {
    'gemini-cli': { enabled: true, store: { version: '1.0.0' }, 'log-level': 'debug', filters: ['/health', '/metrics'], routes: { a: 1 } },
  } });
  expect(list.plugins[0]?.settings.map((s) => s.value)).toEqual(['debug', null, FILTERS_YAML, 'a: 1']);
  expect(list.plugins[0]?.configError).toBe(reportsGeneration ? configError : null);
  // Without a generation, the proxy cannot say which reload its answer came from.
  expect(confirmed).toBe(reportsGeneration);
  for (const comment of ['Keep my comments', 'Global switch', 'Plugin switch', 'Store metadata', 'Audit log level']) expect(fixture.yaml).toContain(`# ${comment}`);
  expect(fixture.applyConfig).toHaveBeenCalledOnce();
  expect(requests()).toEqual(reportsGeneration ? ['GET /plugins', 'GET /plugins', 'GET /plugins'] : ['GET /plugins']);
});

it('keeps a save whose reload poll failed unconfirmed until a later reload', async () => {
  fixture.yaml += SAVED_YAML;
  fetch.mockResolvedValueOnce(listing([{ ...withFields, config_error: 'old rejection' }], GENERATION))
    .mockRejectedValueOnce(new Error('connection reset'));
  const { list, confirmed } = await setPluginSettings('gemini-cli', { 'max-entries': 5 });
  expect(confirmed).toBe(false);
  expect(list.plugins[0]?.settings.find((s) => s.name === 'max-entries')?.value).toBe(5);
  expect(requests()).toEqual(['GET /plugins', 'GET /plugins']);

  // No reload since: an empty save stays unconfirmed, and a same-value save writes and waits again.
  fetch.mockResolvedValueOnce(listing([withFields], GENERATION));
  expect((await setPluginSettings('gemini-cli', {})).confirmed).toBe(false);
  fetch.mockResolvedValueOnce(listing([withFields], GENERATION)).mockResolvedValueOnce(listing([withFields], GENERATION + 1));
  expect((await setPluginSettings('gemini-cli', { 'max-entries': 5 })).confirmed).toBe(true);
  expect(fixture.applyConfig).toHaveBeenCalledTimes(2);
  fetch.mockResolvedValueOnce(listing([withFields], GENERATION + 1));
  expect((await setPluginSettings('gemini-cli', {})).confirmed).toBe(true);
});

it('leaves nothing pending when config.user.yaml cannot be written', async () => {
  fixture.yaml += SAVED_YAML;
  fixture.writeError = new Error('config.user.yaml is locked');
  fetch.mockImplementation(async () => listing([withFields], GENERATION));
  await expect(setPluginSettings('gemini-cli', { 'max-entries': 5 })).rejects.toThrow('locked');
  expect((await setPluginSettings('gemini-cli', {})).confirmed).toBe(true);
  expect(fixture.applyConfig).not.toHaveBeenCalled();
});

it('reapplies a same-value save after a failed apply', async () => {
  fixture.yaml += SAVED_YAML;
  fixture.applyConfig.mockRejectedValueOnce(new Error('config.yaml is locked'));
  fetch.mockResolvedValueOnce(listing([withFields], GENERATION));
  await expect(setPluginSettings('gemini-cli', { 'max-entries': 5 })).rejects.toThrow('locked');
  fetch.mockResolvedValueOnce(listing([withFields], GENERATION)).mockResolvedValueOnce(listing([withFields], GENERATION + 1));
  expect((await setPluginSettings('gemini-cli', { 'max-entries': 5 })).confirmed).toBe(true);
  expect(fixture.applyConfig).toHaveBeenCalledTimes(2);
});

it('skips values config.user.yaml already holds, without writing or waiting', async () => {
  fixture.yaml += SAVED_YAML;
  const before = fixture.yaml;
  fetch.mockImplementation(async () => listing([withFields], GENERATION));
  // Same values, other spellings; routes is already unset.
  const { confirmed } = await setPluginSettings('gemini-cli', { 'log-level': 'info', 'max-entries': 500, filters: '- /health', routes: null });
  expect(confirmed).toBe(true);
  expect(fixture.yaml).toBe(before);
  expect(fixture.applyConfig).not.toHaveBeenCalled();
  expect(requests()).toEqual(['GET /plugins']);
});

it('hides host-owned keys and refuses undeclared, host-owned or mistyped values without writing', async () => {
  fetch.mockImplementation(async () => listing([withFields]));
  const before = fixture.yaml;
  expect((await listPlugins()).plugins[0]?.settings.map((s) => s.name)).toEqual(['log-level', 'max-entries', 'filters', 'routes']);
  const refused: Record<string, PluginSettingValue>[] = [{ priority: 5 }, { enabled: false }, { unknown: 'x' }, { 'log-level': 'verbose' }, { 'max-entries': 1.5 }, { 'max-entries': '5' },
    { filters: 'a: 1' }, { filters: '[unclosed' }, { routes: '[1]' }, { routes: 3 }];
  for (const values of refused) await expect(setPluginSettings('gemini-cli', values)).rejects.toThrow();
  fetch.mockImplementation(async () => listing([withFields], GENERATION)); await setPluginSettings('gemini-cli', {});
  await expect(setPluginSettings('missing', {})).rejects.toThrow('not installed');
  expect(fixture.yaml).toBe(before);
  expect(fixture.applyConfig).not.toHaveBeenCalled();
});
