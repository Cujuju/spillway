import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { MOBILE_CONFIRM_PATH, MOBILE_DEFAULT_RANGE, MOBILE_INVITE_HEADER, MOBILE_UI_PATH, type MobileUIBundle, MOBILE_PATH, MOBILE_RANGES, type MobileRange, type MobileSnapshot } from '@shared/mobileCompanion';
import type { QuotaActivityContent } from '@shared/mobileQuotaActivity';

const LOOPBACK = '127.0.0.1';
const HEADER_TIMEOUT_MS = 5_000;
const ACTIVITY_PATH = '/v1/live-activity';
const MAX_REGISTRATION_BYTES = 8_192;

function reply(res: ServerResponse, status: number, value: unknown): void {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

export type ActivityRegister = (
  payload: { id: string; token: string; hidden: string[]; sandbox?: boolean; startToken?: string; origin?: string } | { end: true },
  phoneId: string | null,
  isAuthorized: () => boolean,
  signal: AbortSignal,
) => Promise<QuotaActivityContent | null>;

async function acceptRegistration(
  req: IncomingMessage, res: ServerResponse, register: ActivityRegister, phoneId: string | null, isAuthorized: () => boolean,
): Promise<void> {
  const chunks: Buffer[] = [];
  let size = 0;
  const unauthorized = () => reply(res, 401, { error: 'Pair with Spillway again.' });
  const disconnect = new AbortController();
  const onClose = () => { if (!res.writableEnded) disconnect.abort(); };
  res.once('close', onClose);
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > MAX_REGISTRATION_BYTES) return isAuthorized() ? reply(res, 413, {}) : unauthorized();
      chunks.push(buf);
    }
    if (!isAuthorized()) return unauthorized();
    const content = await register(JSON.parse(Buffer.concat(chunks).toString('utf8')), phoneId, isAuthorized, disconnect.signal);
    return isAuthorized() ? reply(res, 200, { content }) : unauthorized();
  } catch {
    return isAuthorized() ? reply(res, 503, { error: 'Live Activity registration failed.' }) : unauthorized();
  } finally {
    res.off('close', onClose);
  }
}

export async function startMobileServer(
  port: number,
  access: { authorize: (header: string) => string | null | false; confirm: (header: string, invitation: string) => Promise<boolean> },
  overview: (range: MobileRange) => Promise<MobileSnapshot>,
  ui?: MobileUIBundle | (() => MobileUIBundle | Promise<MobileUIBundle>),
  register?: ActivityRegister,
) {
  const pending = new Map<MobileRange, Promise<MobileSnapshot>>();
  const server = createServer({ headersTimeout: HEADER_TIMEOUT_MS, requestTimeout: HEADER_TIMEOUT_MS }, (req, res) => {
    const authorization = req.headers.authorization ?? '';
    if (req.method === 'POST' && req.url === MOBILE_CONFIRM_PATH) {
      const invite = req.headers[MOBILE_INVITE_HEADER];
      void access.confirm(authorization, typeof invite === 'string' ? invite : '').then(
        (confirmed) => confirmed ? reply(res, 200, null) : reply(res, 401, { error: 'This pairing code has expired or been replaced.' }),
        () => reply(res, 503, { error: 'Could not save pairing. Try again.' }),
      );
      return;
    }
    const caller = access.authorize(authorization);
    if (caller === false) return reply(res, 401, { error: 'Pair with Spillway again.' });
    if (register && req.method === 'POST' && req.url === ACTIVITY_PATH) {
      void acceptRegistration(req, res, register, caller, () => access.authorize(authorization) === caller);
      return;
    }
    if (req.method !== 'GET') return reply(res, 405, { error: 'Use GET.' });
    if (!req.url?.startsWith('/')) return reply(res, 404, { error: 'Unknown path.' });
    const [pathname, search] = req.url.split('?', 2);
    if (pathname === MOBILE_UI_PATH && ui) {
      if (typeof ui === 'function') {
        void Promise.resolve().then(() => ui()).then((bundle) => reply(res, 200, bundle), (error: unknown) => {
          console.error('[mobile] ui read failed:', error);
          reply(res, 503, { error: 'Mobile UI is temporarily unavailable.' });
        });
        return;
      }
      return reply(res, 200, ui);
    }
    if (pathname !== MOBILE_PATH) return reply(res, 404, { error: 'Unknown path.' });
    const range = new URLSearchParams(search).get('range') ?? MOBILE_DEFAULT_RANGE;
    if (!MOBILE_RANGES.includes(range as MobileRange)) return reply(res, 400, { error: 'Unknown time range.' });
    const validRange = range as MobileRange;
    let snapshot = pending.get(validRange);
    if (!snapshot) {
      snapshot = Promise.resolve().then(() => overview(validRange)).finally(() => pending.delete(validRange));
      pending.set(validRange, snapshot);
    }
    void snapshot.then((data) => reply(res, 200, data), (error: unknown) => {
      console.error('[mobile] overview failed:', error);
      reply(res, 503, { error: 'Activity is temporarily unavailable.' });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, LOOPBACK, resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Mobile listener address unavailable.');
  return {
    url: `http://${LOOPBACK}:${address.port}`,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
