import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { SESSION_USAGE_PATH, type AgentApiDiscovery, type SessionSetQuery, type SessionSetReport } from '@shared/sessionUsage';

const TOKEN = 't'.repeat(43);
const MANAGEMENT_KEY = 'm'.repeat(48);
const REPORT = { status: 'complete' } as SessionSetReport;
const EXPECTED_FILE_MODE = 0o600;
const MIN_TOKEN_BYTES = 32;

const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-agent-api-'));
const agentApiFile = path.join(dir, 'agent-api.json');

const serviceMocks = vi.hoisted(() => ({
  sessionUsage: vi.fn(async (_method: string, _q: SessionSetQuery) => ({ status: 'complete' } as SessionSetReport)),
  threadSessions: vi.fn((ids: string[]) => new Map(ids.map((id) => [id, [] as string[]]))),
  writeFileAtomic: vi.fn<(file: string, data: string | Buffer, options?: { mode?: number }) => void>(),
}));

vi.mock('electron', () => ({ safeStorage: {} }));
vi.mock('./paths', () => ({ appPaths: { get agentApiFile() { return agentApiFile; } } }));
vi.mock('./activityService', () => ({ activityLog: { call: serviceMocks.sessionUsage } }));
vi.mock('./conversationNames', () => ({ t3ThreadSessions: serviceMocks.threadSessions }));
vi.mock('./ipcActivity', () => ({ quotaContext: () => ({}) }));
vi.mock('./settingsStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./settingsStore')>();
  serviceMocks.writeFileAtomic.mockImplementation(actual.writeFileAtomic);
  return { ...actual, getSecrets: () => ({ managementKey: MANAGEMENT_KEY }), writeFileAtomic: serviceMocks.writeFileAtomic };
});

import { startAgentApi } from './agentApi';
import { startAgentApiService, stopAgentApiService } from './agentApiService';

let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  stopAgentApiService();
  await close?.();
  close = null;
  serviceMocks.sessionUsage.mockClear();
  serviceMocks.threadSessions.mockClear();
  serviceMocks.writeFileAtomic.mockClear();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function getJson(url: string, pathAndQuery: string, headers: Record<string, string>) {
  const { port } = new URL(url);
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    request({ host: '127.0.0.1', port: Number(port), path: pathAndQuery, headers, method: 'GET' }, (res) => {
      let text = '';
      res.on('data', (c: Buffer) => { text += c.toString(); });
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) as Record<string, unknown> }));
    }).on('error', reject).end();
  });
}

async function serve(threads: Record<string, string[]> = {}, token = TOKEN) {
  const sessionUsage = vi.fn(async (_q: SessionSetQuery) => REPORT);
  const threadSessions = vi.fn((ids: string[]) => new Map(ids.map((id) => [id, threads[id] ?? []])));
  const api = await startAgentApi({ token, sessionUsage, threadSessions });
  close = api.close;
  const get = (pathAndQuery: string, headers: Record<string, string> = { authorization: `Bearer ${token}` }) => getJson(api.url, pathAndQuery, headers);
  return { api, get, sessionUsage, threadSessions };
}

describe('agent API', () => {
  it('listens on loopback only', async () => {
    const { api } = await serve();
    expect(api.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('requires the configured bearer token and rejects missing, empty, or wrong tokens', async () => {
    const { get, sessionUsage } = await serve();
    expect((await get(`${SESSION_USAGE_PATH}?session=claude:s1`, {})).status).toBe(401);
    expect((await get(`${SESSION_USAGE_PATH}?session=claude:s1`, { authorization: 'Bearer ' })).status).toBe(401);
    expect((await get(`${SESSION_USAGE_PATH}?session=claude:s1`, { authorization: `Bearer ${MANAGEMENT_KEY}` })).status).toBe(401);
    expect(sessionUsage).not.toHaveBeenCalled();
  });

  it('rejects all requests when configured with an empty token', async () => {
    const { get, sessionUsage } = await serve({}, '');
    expect((await get(`${SESSION_USAGE_PATH}?session=claude:s1`, { authorization: 'Bearer ' })).status).toBe(401);
    expect(sessionUsage).not.toHaveBeenCalled();
  });

  it('refuses a host name other than loopback, as a rebinding page would send', async () => {
    const { get } = await serve();
    expect((await get(`${SESSION_USAGE_PATH}?session=claude:s1`, { authorization: `Bearer ${TOKEN}`, host: 'attacker.example' })).status).toBe(421);
  });

  it('passes session= and resolved thread= IDs as one set, including encoded %3A IDs', async () => {
    const { get, sessionUsage } = await serve({ 't3-thread': ['codex:n1', 'claude:n2'], 'delegate%3Aabc123': ['agy:n3'] });
    const r = await get(`${SESSION_USAGE_PATH}?session=claude:s1&thread=t3-thread&thread=delegate%253Aabc123&session=claude:s1`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ threads: { 't3-thread': ['codex:n1', 'claude:n2'], 'delegate%3Aabc123': ['agy:n3'] }, report: REPORT });
    expect(sessionUsage).toHaveBeenCalledWith({ sessions: ['claude:s1', 'codex:n1', 'claude:n2', 'agy:n3'] });
  });

  it('refuses a thread T3 Code has no session for instead of reporting without it', async () => {
    const { get, sessionUsage } = await serve();
    const r = await get(`${SESSION_USAGE_PATH}?session=claude:s1&thread=missing`);
    expect(r).toEqual({ status: 422, body: expect.objectContaining({ unresolved: ['missing'] }) as unknown });
    expect(sessionUsage).not.toHaveBeenCalled();
  });

  it('returns a JSON 503 when thread resolution throws', async () => {
    const { get, sessionUsage, threadSessions } = await serve();
    threadSessions.mockImplementationOnce(() => { throw new Error('no such table: orchestration_v2_projection_provider_threads'); });
    expect(await get(`${SESSION_USAGE_PATH}?thread=t3-thread`)).toEqual({ status: 503, body: { error: 'Activity is unavailable' } });
    expect(sessionUsage).not.toHaveBeenCalled();
  });

  it('rejects an empty query and unknown paths', async () => {
    const { get } = await serve();
    expect((await get(SESSION_USAGE_PATH)).status).toBe(400);
    expect((await get('/v1/other')).status).toBe(404);
  });
});

describe('agent API service discovery and token lifecycle', () => {
  const readDiscovery = () => JSON.parse(readFileSync(agentApiFile, 'utf8')) as AgentApiDiscovery;

  it('publishes url, pid and token with mode 0o600, accepts only that token, and removes the file on stop', async () => {
    await startAgentApiService();
    const discovery = readDiscovery();
    expect(discovery.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(discovery.pid).toBe(process.pid);
    expect(typeof discovery.token).toBe('string');
    expect(Buffer.from(discovery.token, 'base64url').length).toBeGreaterThanOrEqual(MIN_TOKEN_BYTES);
    expect(serviceMocks.writeFileAtomic).toHaveBeenCalledWith(agentApiFile, expect.any(String), { mode: EXPECTED_FILE_MODE });

    const query = `${SESSION_USAGE_PATH}?session=claude:s1`;
    expect((await getJson(discovery.url, query, { authorization: `Bearer ${MANAGEMENT_KEY}` })).status).toBe(401);
    expect((await getJson(discovery.url, query, { authorization: 'Bearer ' })).status).toBe(401);
    expect((await getJson(discovery.url, query, {})).status).toBe(401);
    expect(serviceMocks.sessionUsage).not.toHaveBeenCalled();

    const ok = await getJson(discovery.url, query, { authorization: `Bearer ${discovery.token}` });
    expect(ok.status).toBe(200);
    expect(serviceMocks.sessionUsage).toHaveBeenCalledOnce();

    stopAgentApiService();
    expect(existsSync(agentApiFile)).toBe(false);
  });

  it('generates a new token on every launch and rejects the previous launch token', async () => {
    await startAgentApiService();
    const first = readDiscovery();
    stopAgentApiService();

    await startAgentApiService();
    const second = readDiscovery();
    expect(second.token).not.toBe(first.token);

    const query = `${SESSION_USAGE_PATH}?session=claude:s1`;
    expect((await getJson(second.url, query, { authorization: `Bearer ${first.token}` })).status).toBe(401);
    expect((await getJson(second.url, query, { authorization: `Bearer ${second.token}` })).status).toBe(200);
  });

  it.runIf(process.platform !== 'win32')('writes agent-api.json with POSIX mode 0o600 even over a looser stale temp file', async () => {
    const tmp = `${agentApiFile}.tmp`;
    writeFileSync(tmp, 'stale', { mode: 0o644 });
    chmodSync(tmp, 0o644);
    writeFileSync(agentApiFile, 'stale', { mode: 0o644 });
    chmodSync(agentApiFile, 0o644);

    await startAgentApiService();
    expect(statSync(agentApiFile).mode & 0o777).toBe(EXPECTED_FILE_MODE);
  });
});
