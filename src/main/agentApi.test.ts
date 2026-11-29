import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SESSION_USAGE_PATH, type SessionSetQuery, type SessionSetReport } from '@shared/sessionUsage';
import { startAgentApi } from './agentApi';

const KEY = 'k'.repeat(48);
const REPORT = { status: 'complete' } as SessionSetReport;
let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function serve(threads: Record<string, string[]> = {}) {
  const sessionUsage = vi.fn(async (_q: SessionSetQuery) => REPORT);
  const threadSessions = vi.fn((ids: string[]) => new Map(ids.map((id) => [id, threads[id] ?? []])));
  const api = await startAgentApi({ key: () => KEY, sessionUsage, threadSessions });
  close = api.close;
  const port = Number(new URL(api.url).port);
  const get = (path: string, headers: Record<string, string> = { authorization: `Bearer ${KEY}` }) => new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, headers, method: 'GET' }, (res) => {
      let text = '';
      res.on('data', (c: Buffer) => { text += c.toString(); });
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) as Record<string, unknown> }));
    }).on('error', reject).end();
  });
  return { api, get, sessionUsage, threadSessions, port };
}

describe('agent API', () => {
  it('listens on loopback only', async () => {
    const { api } = await serve();
    expect(api.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('requires the management key', async () => {
    const { get, sessionUsage } = await serve();
    expect((await get(`${SESSION_USAGE_PATH}?session=claude:s1`, {})).status).toBe(401);
    expect((await get(`${SESSION_USAGE_PATH}?session=claude:s1`, { authorization: 'Bearer wrong' })).status).toBe(401);
    expect(sessionUsage).not.toHaveBeenCalled();
  });

  it('refuses a host name other than loopback, as a rebinding page would send', async () => {
    const { get } = await serve();
    expect((await get(`${SESSION_USAGE_PATH}?session=claude:s1`, { authorization: `Bearer ${KEY}`, host: 'attacker.example' })).status).toBe(421);
  });

  it('passes session= and resolved thread= IDs as one set', async () => {
    const { get, sessionUsage } = await serve({ 't3-thread': ['codex:n1', 'claude:n2'] });
    const r = await get(`${SESSION_USAGE_PATH}?session=claude:s1&thread=t3-thread&session=claude:s1`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ threads: { 't3-thread': ['codex:n1', 'claude:n2'] }, report: REPORT });
    expect(sessionUsage).toHaveBeenCalledWith({ sessions: ['claude:s1', 'codex:n1', 'claude:n2'] });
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
