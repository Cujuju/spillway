/** Fake proxy: answers the app's management API calls with fixtures.mts data. Shapes follow docs/desktop-api.md in the fork; anything else is 404. */

import { CANARY_PROBES } from '../../src/shared/canary.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CAPTURE_BODY_LIMIT } from '../../src/shared/archive.ts';
import { readFileSync, statSync } from 'node:fs';
import { parseDocument } from 'yaml';
import { ACCOUNTS, disabledKeyAccounts, usageWindows, type DemoData } from './fixtures.mts';
import { demoResetCredits } from './resetCredits.mts';

const MANAGEMENT_PREFIX = '/v8/management';
/** Shown as the proxy version on the sidebar card, so screenshots never claim a real release. */
const DEMO_VERSION = 'demo';
/** SSE comment cadence; keeps the stream from looking idle to proxies or timeouts. */
const KEEPALIVE_MS = 15_000;
// Keep enough captured turns for every offered sample size.
const THINKING_DEMO_TURNS = 40;
// Archive ingestion accepts four captures per page.
const DEMO_CAPTURE_PAGE_SIZE = 4;
/** OpenAI's device-code page, as the fork's Codex device sign-in returns it. */
const DEMO_DEVICE_VERIFICATION_URL = 'https://auth.openai.com/codex/device';
// Every fifth synthetic turn differs, deterministically.
const THINKING_DEMO_DIFFER_EVERY = 5;
const LOOPBACK = '127.0.0.1';
/** Replay pace (500 requests/s): the app stores them faster, so its 4,000-entry queue (ACTIVITY_QUEUE_CAP) never fills. */
const REPLAY_BATCH = 250;
const REPLAY_PAUSE_MS = 500;
const DEMO_HISTORY_TURNS = 96;
const DEMO_TURN_TEXT = 'Captured exchanges keep the original protocol body for local inspection. ';
const DEMO_TURN_REPEATS = Math.ceil(CAPTURE_BODY_LIMIT / DEMO_HISTORY_TURNS / Buffer.byteLength(DEMO_TURN_TEXT));
const DEMO_PLUGINS_DIR = '/demo/plugins';
const INITIAL_CONFIG_GENERATION = 0;
const AUDIT_MAX_ENTRIES_FIELD = 'max-entries';
const AUDIT_MIN_ENTRIES = 1;
/** Store entries. Tags repeat so the store sidebar groups them. */
const DEMO_PLUGINS = [
  { id: 'gemini-cli', name: 'Gemini CLI', description: 'Sign in with a Gemini CLI account.', author: 'Demo', version: '1.0.0', repository: 'https://example.com/gemini-cli', tags: ['Provider', 'Sign-in'] },
  { id: 'request-audit', name: 'Request Audit', description: 'Record a summary of each request.', author: 'Demo', version: '1.0.0', repository: 'https://example.com/request-audit', tags: ['Observability', 'Logging'] },
  {
    id: 'usage-export', name: 'Usage Export', description: 'Write hourly token totals to CSV.', author: 'Demo', version: '1.2.0',
    repository: 'https://example.com/usage-export', tags: ['observability', 'Export'],
  },
  {
    id: 'header-rewrite', name: 'Header Rewrite', description: 'Add, replace or drop request headers per client.', author: 'Demo', version: '1.1.0',
    repository: 'https://example.com/header-rewrite', tags: ['Routing', 'Interceptor'],
  },
  {
    id: 'model-alias-router', name: 'Model Alias Router with Per-Client Fallback Chains and Weighted Balancing Across Providers',
    description: 'Map model aliases to ordered fallbacks.', author: 'Demo', version: '2.0.0', repository: 'https://example.com/model-alias-router', tags: ['Routing', 'Provider'],
  },
];
/** Plugins installed at startup, by ID; a version older than the store's offers an update. */
const DEMO_INSTALLED_VERSIONS: Record<string, string> = { 'usage-export': '1.2.0', 'header-rewrite': '0.9.0' };
const AUDIT_CONFIG_FIELDS = [
  { name: 'include-bodies', type: 'boolean', default: false, description: 'Include request bodies in audit records.' },
  { name: 'log-level', type: 'enum', default: 'info', enum_values: ['info', 'debug'], description: 'Audit log level.' },
  { name: AUDIT_MAX_ENTRIES_FIELD, type: 'integer', default: 500, description: 'Maximum audit records to keep.' },
  { name: 'sample-rate', type: 'number', default: 1, description: 'Fraction of requests to record.' },
  { name: 'label', type: 'string', default: '', description: 'Label to add to each audit record.' },
  { name: 'skip-paths', type: 'array', default: [], description: 'Request paths to leave out, one YAML list item each.' },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface DemoProxy {
  endpoint: string;
  /** Request events the stream replays to its first reader. */
  eventCount: number;
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let text = '';
    req.on('data', (chunk) => (text += chunk));
    req.on('end', () => {
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        resolve({});
      }
    });
  });
}

const json = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'X-CPA-VERSION': DEMO_VERSION });
  res.end(JSON.stringify(body));
};

export function thinkingDemoEvents(events: DemoData['events']) {
  // Standalone transcripts need a single request across the entire replay, including failed attempts.
  const counts = new Map<string, number>();
  for (const { turn_key } of events) {
    if (turn_key) counts.set(turn_key, (counts.get(turn_key) ?? 0) + 1);
  }
  // The final request already owns the partial archive capture.
  return events.filter(e => e !== events.at(-1) && e.provider === 'claude' && e.session_kind === 'root'
    && !e.failed && e.turn_key && counts.get(e.turn_key) === 1).slice(-THINKING_DEMO_TURNS);
}

/** The demo reads API-key and plugin settings from the profile's config.user.yaml. */
export async function startDemoProxy(data: DemoData, userConfigPath?: string): Promise<DemoProxy> {
  const preferred = new Map<string, string>();
  const spent = new Map<string, number>();
  /** Credential names turned off through PATCH /credentials/status. */
  const disabled = new Set<string>();
  // A missing or unparsable file switches no key off for that answer, so the demo keeps serving.
  const offKeys = () => {
    try {
      return userConfigPath ? disabledKeyAccounts(readFileSync(userConfigPath, 'utf8')) : [];
    } catch {
      return [];
    }
  };
  const usage = () => usageWindows(data, preferred, spent, new Set([...disabled, ...offKeys()]));
  /** Installed version by plugin ID. */
  const installedPlugins = new Map(Object.entries(DEMO_INSTALLED_VERSIONS));
  const pluginConfig = () => {
    try {
      if (!userConfigPath) return undefined;
      const configGeneration = statSync(userConfigPath).mtimeMs;
      return { doc: parseDocument(readFileSync(userConfigPath, 'utf8')), configGeneration };
    } catch {
      return undefined;
    }
  };
  const pluginPath = (id: string) => `${DEMO_PLUGINS_DIR}/${id}`;
  const installedPluginList = () => {
    const { doc, configGeneration = INITIAL_CONFIG_GENERATION } = pluginConfig() ?? {};
    const plugins_enabled = doc?.getIn(['plugins', 'enabled']) === true;
    const plugins = DEMO_PLUGINS.filter(({ id }) => installedPlugins.has(id)).map(({ id, name, author, repository }) => {
      const version = installedPlugins.get(id);
      const enabled = doc?.getIn(['plugins', 'configs', id, 'enabled']) !== false;
      const effectiveEnabled = plugins_enabled && enabled;
      const provider = id === 'gemini-cli' ? id : '';
      const auditLoaded = effectiveEnabled && id === 'request-audit';
      const maxEntries = doc?.getIn(['plugins', 'configs', id, AUDIT_MAX_ENTRIES_FIELD]);
      return {
        id, path: pluginPath(id), configured: true, registered: effectiveEnabled, enabled, effective_enabled: effectiveEnabled,
        supports_oauth: !!provider, oauth_provider: provider, oauth_providers: provider ? [provider] : [],
        oauth_provider_entries: provider ? [{ identifier: provider, name }] : [],
        metadata: { name, version, author, github_repository: repository },
        config_fields: auditLoaded ? AUDIT_CONFIG_FIELDS : undefined,
        config_error: auditLoaded && typeof maxEntries === 'number' && maxEntries < AUDIT_MIN_ENTRIES
          ? `${AUDIT_MAX_ENTRIES_FIELD} must be at least ${AUDIT_MIN_ENTRIES}` : undefined,
      };
    });
    return { plugins_enabled, plugins_dir: DEMO_PLUGINS_DIR, config_generation: configGeneration, plugins };
  };
  let replayed = false;
  let captureEnabled = false;
  const captureEpoch = 'demo-capture-epoch';
  const demoTrace = (id: string) => `demo-inbound-${id}`;
  const demoCapture = () => {
    const e = data.events.at(-1)!;
    const model = 'claude-sonnet-4-6';
    const request = JSON.stringify({ model, max_tokens: 1024,
      system: 'Help inspect the local request archive. Explain what was captured and what was truncated.',
      tools: [{ name: 'inspect_archive', description: 'Read local archive totals.', input_schema: { type: 'object', properties: { scope: { type: 'string' } } } }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Inspect the request archive for alex@example.com.' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'I will check the captured exchanges.' }, { type: 'tool_use', id: 'tool_demo_1', name: 'inspect_archive', input: { scope: 'today' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool_demo_1', content: '12 exchanges captured; 2 request bodies reached the recording limit.' }] },
        ...Array.from({ length: DEMO_HISTORY_TURNS }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `Earlier conversation turn ${index + 1}: ` + DEMO_TURN_TEXT.repeat(DEMO_TURN_REPEATS) }] })),
        { role: 'user', content: 'Summarize the large and truncated exchanges.' },
      ],
    });
    return { id: 'demo-capture-1', traceId: demoTrace(e.request_id), epoch: captureEpoch, sequence: 1, startedAt: e.at,
      method: 'POST', path: '/v1/messages', status: 200, state: 'partial', reason: 'byte-limit',
      request: request.slice(0, CAPTURE_BODY_LIMIT / 2) + request.slice(-CAPTURE_BODY_LIMIT / 2),
      requestCut: { offset: CAPTURE_BODY_LIMIT / 2, omitted: Buffer.byteLength(request) - CAPTURE_BODY_LIMIT }, responseCut: null,
      response: JSON.stringify({ id: 'msg_demo_1', type: 'message', role: 'assistant', model,
        content: [{ type: 'text', text: 'The archive contains 12 exchanges. Large request bodies retain their head and tail around an omitted middle.' }, { type: 'tool_use', id: 'tool_demo_2', name: 'inspect_archive', input: { scope: 'truncated' } }],
        stop_reason: 'tool_use', usage: { input_tokens: 70000, output_tokens: 80 } }),
      requestType: 'application/json', responseType: 'application/json', requestEncoding: '', responseEncoding: '' };
  };
  const thinkingCaptures = thinkingDemoEvents(data.events).map((e, index) => ({
    id: `demo-thinking-${index}`, traceId: demoTrace(e.request_id), epoch: captureEpoch, sequence: index + 2, startedAt: e.at,
    method: 'POST', path: '/v1/messages', status: 200, state: 'complete', reason: '', requestCut: null, responseCut: null,
    request: JSON.stringify({ model: e.model, max_tokens: 1024, output_config: { effort: e.reasoning_effort }, messages: [
      { role: 'user', content: 'For each synthetic turn, report its inspection status in two words.' },
      { role: 'assistant', content: 'All synthetic turns have completed inspection.' },
      { role: 'user', content: `Inspect synthetic turn ${index}` },
    ] }),
    response: JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'Inspection complete.' }], stop_reason: 'end_turn' }),
    requestType: 'application/json', responseType: 'application/json', requestEncoding: '', responseEncoding: '',
  }));
  const streams = new Set<ServerResponse>();

  function events(res: ServerResponse): void {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('id: 0\nevent: ready\ndata: {}\n\n');
    streams.add(res);
    res.on('close', () => streams.delete(res));
    // Replayed once: the app stores what it reads, so a reconnect must not add the same requests again.
    if (!replayed) void replay(res);
    replayed = true;
  }

  async function replay(res: ServerResponse): Promise<void> {
    for (let i = 0; i < data.events.length && streams.has(res); i += REPLAY_BATCH) {
      res.write(data.events.slice(i, i + REPLAY_BATCH).map((e, offset) => `id: ${i + offset + 1}\nevent: request\ndata: ${JSON.stringify({ ...e, cache_creation_1h_tokens: 0, cache_creation_long_tokens: 0, tier: e.tier ?? 'standard', trace_id: demoTrace(e.request_id) })}\n\n`).join(''));
      await sleep(REPLAY_PAUSE_MS);
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'POST' && ['/v1/messages', '/v1/chat/completions'].includes(req.url ?? '')) {
      const body = await readBody(req), messages = body.messages as { role: string; content: string }[];
      if (req.headers['x-cpa-purpose'] === 'thinking-test') {
        if (req.url === '/v1/messages' && messages[0]?.role !== 'user') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'messages: first message must use the "user" role' } }));
          return;
        }
        const prompt = JSON.stringify(messages), instructions = body.system ?? messages.find((m) => m.role === 'system')?.content;
        const screen = typeof instructions === 'string' && instructions.startsWith('Assess one historical task');
        const judge = typeof instructions === 'string' && (instructions.startsWith('Grade one standalone reply') || instructions.startsWith('Grade one reply using'));
        const differs = judge ? prompt.includes('Different outcome.') : (body.output_config as { effort?: string })?.effort === 'low' && Number(prompt.match(/synthetic turn (\d+)/)?.[1] ?? 1) % THINKING_DEMO_DIFFER_EVERY === 0;
        const text = screen ? JSON.stringify({ category: 'Debugging', status: 'ready', criteria: 'Report the inspection result.' })
          : judge ? JSON.stringify({ verdict: differs ? 'fail' : 'pass', reason: differs ? 'The answer omitted the inspection.' : 'The reply addressed the prompt.' }) : differs ? 'Different outcome.' : 'Inspection complete.';
        return json(res, req.url === '/v1/messages' ? { type: 'message', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 20 } } : { choices: [{ finish_reason: 'stop', message: { content: text } }], usage: { prompt_tokens: 100, completion_tokens: 20 } });
      }
      const probe = CANARY_PROBES.find((p) => p.prompt === messages?.[0]?.content);
      const answer = `ANSWER: ${probe?.id === 'seats' ? 'B' : probe?.answer ?? 'unknown'}`;
      json(res, req.url === '/v1/messages' ? { model: body.model, content: [{ type: 'text', text: answer }], usage: { output_tokens: 120, output_tokens_details: { thinking_tokens: 100 } } } : { model: body.model, choices: [{ message: { content: answer } }], usage: { completion_tokens: 120, completion_tokens_details: { reasoning_tokens: 100 } } });
      return;
    }
    const url = new URL(req.url ?? '/', `http://${LOOPBACK}`);
    const path = url.pathname.startsWith(MANAGEMENT_PREFIX) ? url.pathname.slice(MANAGEMENT_PREFIX.length) : null;
    const route = `${req.method} ${path}`;
    switch (route) {
      case 'GET /config/routing/strategy': return json(res, { strategy: 'soonest-reset' });
      case 'GET /usage/windows':
      case 'POST /usage/refresh': return json(res, usage());
      case 'GET /usage/events': return events(res);
      case 'POST /usage/reset-credit': {
        const body = await readBody(req);
        const account = ACCOUNTS.find((a) => a.authIndex === body.auth_index);
        if (!account) return json(res, { error: 'Account not found' }, 404);
        if (account.provider === 'codex') return json(res, { code: 'nothing_to_reset', windows_reset: 0, usage: usage() });
        const grant = demoResetCredits(account.provider, account.authIndex, data.now, spent)?.grants?.find((g) => g.id === body.grant_id);
        if (!grant?.applicable) return json(res, { code: 'no_credit', windows_reset: 0, usage: usage() });
        spent.set(grant.id, (spent.get(grant.id) ?? 0) + 1);
        return json(res, { code: 'reset', windows_reset: 0, usage: usage() });
      }
      case 'POST /usage/start-window': return json(res, { usage: usage() });
      case 'GET /routing/preferred-auth':
      case 'PUT /routing/preferred-auth': {
        if (req.method === 'PUT') {
          const body = await readBody(req);
          if (typeof body.provider === 'string' && typeof body.auth_index === 'string') {
            if (body.auth_index) preferred.set(body.provider, body.auth_index);
            else preferred.delete(body.provider);
          }
        }
        return json(res, { preferred: Object.fromEntries(preferred) });
      }
      case 'POST /routing/move-session': return json(res, { bound: 1 });
      case 'GET /oauth/auth-url': {
        const state = `demo-${Date.now()}`, mode = url.searchParams.get('mode');
        // A re-sign-in names its auth file instead of a provider.
        const provider = url.searchParams.get('provider') ?? ACCOUNTS.find((a) => a.id === url.searchParams.get('name'))?.provider;
        if (mode === 'device' && provider === 'codex') {
          return json(res, { status: 'ok', state, url: DEMO_DEVICE_VERIFICATION_URL, verification_uri: DEMO_DEVICE_VERIFICATION_URL, flow: 'device', user_code: 'DEMO-CODE', interval: 5, expires_in: 900 });
        }
        if (provider === 'antigravity-cli') {
          return json(res, { status: 'ok', state, flow: 'complete', completed: true, auth_id: 'antigravity-cli.json' });
        }
        return json(res, { status: 'ok', state, url: 'https://example.invalid/oauth/authorize', ...(mode === 'code' && provider === 'claude' ? { flow: 'code' } : {}) });
      }
      case 'GET /oauth/status': return json(res, { status: 'wait' });
      case 'DELETE /oauth/session': return json(res, { status: 'ok' });
      case 'POST /oauth/callback': {
        const body = await readBody(req);
        if (typeof body.state !== 'string' || !body.state) return json(res, { status: 'error', error: 'state is required' }, 400);
        if (!body.code && !body.redirect_url) return json(res, { status: 'error', error: 'code or error is required' }, 400);
        return json(res, { status: 'ok' });
      }
      case 'GET /server/lockouts': return json(res, { lockouts: [] });
      case 'GET /plugins':
        res.setHeader('X-CPA-SUPPORT-PLUGIN', '1');
        return json(res, installedPluginList());
      case 'GET /plugins/store': return json(res, { plugins: DEMO_PLUGINS.map((plugin) => {
        const installed = installedPlugins.get(plugin.id);
        return { ...plugin, installed: installed !== undefined, installed_version: installed ?? '', update_available: installed !== undefined && installed !== plugin.version };
      }) });
      case 'PUT /observability/captures/lease': {
        captureEnabled = (await readBody(req)).enabled === true;
        return json(res, { leaseSeconds: 0, version: 2, bodyLimit: CAPTURE_BODY_LIMIT });
      }
      case 'GET /observability/captures': return json(res, { version: 1, epoch: captureEpoch, dropped: 0, records: captureEnabled && data.events.length ? [demoCapture(), ...thinkingCaptures].filter((c) => c.sequence > Number(url.searchParams.get('after') ?? 0)).slice(0, DEMO_CAPTURE_PAGE_SIZE) : [] });
      case 'POST /observability/captures/ack': return json(res, {});
      case 'DELETE /observability/captures': return json(res, {});
      case 'PATCH /credentials/status': {
        const body = await readBody(req);
        if (typeof body.name === 'string') {
          if (body.disabled === true) disabled.add(body.name);
          else disabled.delete(body.name);
        }
        return json(res, {});
      }
      case 'POST /server/handoff': {
        const body = await readBody(req);
        const graceMs = typeof body.grace_ms === 'number' && body.grace_ms > 0 ? body.grace_ms : 60_000;
        const token = typeof body.handoff_token === 'string' && body.handoff_token.length >= 32 ? body.handoff_token : '0'.repeat(64);
        return json(res, { status: 'handoff_pending', handoff_token: token, grace_ms: graceMs, expires_at: new Date(Date.now() + graceMs).toISOString() });
      }
      case 'POST /server/claim': {
        const body = await readBody(req);
        return json(res, { status: 'claimed', parent_pid: typeof body.parent_pid === 'number' ? body.parent_pid : 0 });
      }
      case 'DELETE /server/lockouts':
      case 'POST /server/shutdown':
      case 'PATCH /credentials/fields': return json(res, {});
      case 'POST /credentials/refresh': return json(res, { results: ACCOUNTS.filter((a) => !a.apiKey).map((a) => ({ id: a.id, success: true })) });
      case 'GET /credentials/models': {
        const account = ACCOUNTS.find((a) => a.id === url.searchParams.get('name'));
        return json(res, { models: (account?.models ?? []).map((id) => ({ id, owned_by: account?.provider })) });
      }
      default: {
        const installId = /^POST \/plugins\/store\/([^/]+)\/install$/.exec(route)?.[1];
        const storePlugin = DEMO_PLUGINS.find(({ id }) => id === installId);
        if (storePlugin) {
          const { id, version } = storePlugin;
          installedPlugins.set(id, version);
          return json(res, { status: 'installed', id, version, path: pluginPath(id), restart_required: false });
        }
        const configId = /^GET \/config\/plugins\/configs\/([^/]+)$/.exec(route)?.[1];
        if (configId) {
          const plugin = DEMO_PLUGINS.find(({ id }) => id === configId && installedPlugins.has(id));
          if (!plugin) return json(res, { error: 'not_found' }, 404);
          return json(res, pluginConfig()?.doc.getIn(['plugins', 'configs', configId]) ?? { enabled: true, store: plugin });
        }
        const deleteId = /^DELETE \/plugins\/([^/]+)$/.exec(route)?.[1];
        if (deleteId && installedPlugins.delete(deleteId)) return json(res, { status: 'deleted', id: deleteId });
        return json(res, { error: `demo proxy: ${route} not implemented` }, 404);
      }
    }
  }

  const server = createServer((req, res) => void route(req, res));
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  const keepalive = setInterval(() => streams.forEach((s) => s.write(': keepalive\n\n')), KEEPALIVE_MS);
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://${LOOPBACK}:${port}`,
    eventCount: data.events.length,
    close: () => {
      clearInterval(keepalive);
      streams.forEach((s) => s.end());
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
