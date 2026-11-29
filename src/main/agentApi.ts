/** Loopback HTTP API for agents (docs/agent-api.md): session-set usage while the app runs (#293). */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { normalizeSessionSetQuery, MAX_SESSION_SET, type SessionSetQuery, type SessionSetReport } from '@shared/sessionUsage';

/** Discovery file in the data folder: `{ url, pid }`, rewritten each launch, removed on quit. */
export const AGENT_API_FILE = 'agent-api.json';
export const SESSION_USAGE_PATH = '/v1/session-usage';
/** Loopback only; the OS picks a free port, published through AGENT_API_FILE. */
const LOOPBACK = '127.0.0.1';
const LOOPBACK_NAMES = [LOOPBACK, 'localhost'];

export interface AgentApiDeps {
  /** Bearer token: the stable management key outside tools already use. */
  key: () => string;
  sessionUsage: (q: SessionSetQuery) => Promise<SessionSetReport | null>;
  /** T3 Code thread ID → its Activity session IDs. */
  threadSessions: (threadIds: string[]) => Map<string, string[]>;
}

export interface SessionUsageResponse { threads: Record<string, string[]>; report: SessionSetReport }

const digest = (s: string) => createHash('sha256').update(s).digest();
const authorized = (header: string | undefined, key: string) => !!key && !!header?.startsWith('Bearer ') && timingSafeEqual(digest(header.slice('Bearer '.length)), digest(key));
function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export function agentApiHandler(deps: AgentApiDeps, port: () => number) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // A rebinding page reaches loopback under its own host name; only loopback names are served.
    if (!LOOPBACK_NAMES.some((name) => req.headers.host === `${name}:${port()}`)) return reply(res, 421, { error: 'Misdirected request' });
    if (!authorized(req.headers.authorization, deps.key())) return reply(res, 401, { error: 'Send Authorization: Bearer <management key>' });
    const url = new URL(req.url ?? '/', `http://${LOOPBACK}`);
    if (url.pathname !== SESSION_USAGE_PATH) return reply(res, 404, { error: `Unknown path; use ${SESSION_USAGE_PATH}` });
    if (req.method !== 'GET') return reply(res, 405, { error: 'Use GET' });
    const threadIds = [...new Set(url.searchParams.getAll('thread'))];
    const threads = Object.fromEntries(deps.threadSessions(threadIds));
    const unresolved = threadIds.filter((id) => !threads[id]?.length);
    if (unresolved.length) return reply(res, 422, { error: 'T3 Code has no provider session for these threads', unresolved });
    const query = normalizeSessionSetQuery({ sessions: [...url.searchParams.getAll('session'), ...Object.values(threads).flat()] });
    if (!query) return reply(res, 400, { error: `Give 1 to ${MAX_SESSION_SET} session= or thread= parameters` });
    try {
      const report = await deps.sessionUsage(query);
      if (!report) return reply(res, 400, { error: 'Malformed query' });
      reply(res, 200, { threads, report } satisfies SessionUsageResponse);
    } catch (error) {
      console.error('[agent-api] session usage failed:', error);
      reply(res, 503, { error: 'Activity is unavailable' });
    }
  };
}

/** Listens on loopback at a free port; the caller publishes `url` in AGENT_API_FILE. */
export async function startAgentApi(deps: AgentApiDeps): Promise<{ url: string; close: () => Promise<void> }> {
  let port = 0;
  const server = createServer((req, res) => void agentApiHandler(deps, () => port)(req, res));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: LOOPBACK, port: 0 }, resolve);
  });
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://${LOOPBACK}:${port}`,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
