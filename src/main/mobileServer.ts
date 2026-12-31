import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { gzip } from 'node:zlib';
import {
  MOBILE_CONFIRM_PATH, MOBILE_DEFAULT_RANGE, MOBILE_DISMISS_EARLY_RESETS_PATH, MOBILE_INVITE_HEADER, MOBILE_LINK_PATH, MOBILE_PATH,
  MOBILE_PUSH_TOKEN_PATH, MOBILE_RANGES, MOBILE_RESET_CREDIT_PATH, MOBILE_UI_HAVE_PARAM, MOBILE_UI_PATH,
  type MobileDismissEarlyResetsReply, type MobileDismissEarlyResetsRequest, type MobilePushTokenRequest,
  type MobileRange, type MobileResetCreditReply, type MobileResetCreditRequest,
  type MobileDesktopInfo, type MobileLinkReply, type MobileLinkRequest, type MobileLinkResult, type MobileSnapshot, type MobileUIBundle, type MobileUIReply,
} from '@shared/mobileCompanion';
import { MAX_DISMISSED_EARLY_RESETS, type EarlyResetDismissal, type EarlyResetDismissalInput } from '@shared/earlyResets';
import type { QuotaActivityContent } from '@shared/mobileQuotaActivity';
import type { ResetCreditOutcome } from '@shared/types';

const LOOPBACK = '127.0.0.1';
const HEADER_TIMEOUT_MS = 5_000;
const ACTIVITY_PATH = '/v1/live-activity';
const MAX_POST_BYTES = 8_192;
// iOS flushes its entire queue. Allow 320 escaped identifier characters plus timestamps, field names and JSON framing per entry.
const DISMISSAL_BYTES_PER_ITEM = 3 * 1024;
const MAX_DISMISSAL_BYTES = MAX_DISMISSED_EARLY_RESETS * DISMISSAL_BYTES_PER_ITEM;

export function acceptsGzip(header: string | undefined): boolean {
  return header?.toLowerCase().split(',').some((entry) => {
    const [name, quality] = entry.trim().split(/\s*;\s*/, 2);
    return name === 'gzip' && !/^q\s*=\s*0(?:\.0*)?$/.test(quality ?? '');
  }) ?? false;
}

function reply(res: ServerResponse, status: number, value: unknown): void {
  if (res.destroyed) return;
  const body = JSON.stringify(value);
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Vary: 'Accept-Encoding' };
  if (!acceptsGzip(res.req.headers['accept-encoding'])) {
    res.writeHead(status, headers);
    res.end(body);
    return;
  }
  gzip(body, (error, compressed) => {
    if (res.destroyed) return;
    res.writeHead(status, error ? headers : { ...headers, 'Content-Encoding': 'gzip' });
    res.end(error ? body : compressed);
  });
}

function versionUI({ javascript, stylesheet }: MobileUIBundle): Required<MobileUIReply> {
  const version = createHash('sha256').update(JSON.stringify([javascript, stylesheet])).digest('hex');
  return { version, javascript, stylesheet };
}

const unauthorized = (res: ServerResponse) => reply(res, 401, { error: 'Pair with Spillway again.' });

async function readPostBody(req: IncomingMessage, limit = MAX_POST_BYTES): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limit) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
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
  const disconnect = new AbortController();
  const onClose = () => { if (!res.writableEnded) disconnect.abort(); };
  res.once('close', onClose);
  try {
    const body = await readPostBody(req);
    if (!isAuthorized()) return unauthorized(res);
    if (!body) return reply(res, 413, {});
    const content = await register(JSON.parse(body.toString('utf8')), phoneId, isAuthorized, disconnect.signal);
    return isAuthorized() ? reply(res, 200, { content }) : unauthorized(res);
  } catch {
    return isAuthorized() ? reply(res, 503, { error: 'Live Activity registration failed.' }) : unauthorized(res);
  } finally {
    res.off('close', onClose);
  }
}

type SpendReset = (request: MobileResetCreditRequest) => Promise<ResetCreditOutcome>;

function isResetCreditRequest(payload: unknown): payload is MobileResetCreditRequest {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const { desktopId, accountId, grantId } = payload as Partial<MobileResetCreditRequest>;
  return typeof desktopId === 'string' && desktopId.length > 0
    && typeof accountId === 'string' && accountId.length > 0 && (grantId === undefined || typeof grantId === 'string');
}

async function acceptResetCredit(
  req: IncomingMessage, res: ServerResponse, desktopId: string, spendReset: SpendReset, isAuthorized: () => boolean,
): Promise<void> {
  const invalid = () => reply(res, 400, { error: 'Invalid reset request.' });
  let payload: unknown;
  try {
    const body = await readPostBody(req);
    if (!isAuthorized()) return unauthorized(res);
    if (!body) return reply(res, 413, {});
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return isAuthorized() ? invalid() : unauthorized(res);
  }
  if (!isResetCreditRequest(payload)) return invalid();
  if (payload.desktopId !== desktopId) return reply(res, 200, { error: 'This screen shows another desktop. Refresh and try again.' });
  let result: MobileResetCreditReply;
  try {
    result = { outcome: await spendReset(payload) };
  } catch (error) {
    result = { error: error instanceof Error ? error.message : String(error) };
  }
  return isAuthorized() ? reply(res, 200, result) : unauthorized(res);
}

export type LinkFromPhone = (link: string) => Promise<MobileLinkResult>;
export type DismissEarlyResetsFromPhone = (items: EarlyResetDismissalInput[]) => EarlyResetDismissal[] | Promise<EarlyResetDismissal[]>;
export type RegisterPushTokenFromPhone = (
  payload: MobilePushTokenRequest,
  phoneId: string | null,
  isAuthorized: () => boolean,
) => Promise<void> | void;

const isLinkRequest = (payload: unknown): payload is MobileLinkRequest => typeof (payload as Partial<MobileLinkRequest> | null)?.link === 'string';

async function acceptLink(
  req: IncomingMessage, res: ServerResponse, link: LinkFromPhone | undefined, phoneId: string | null, isAuthorized: () => boolean,
): Promise<void> {
  const invalid = () => reply(res, 400, { error: 'Invalid link request.' });
  let payload: unknown;
  try {
    const body = await readPostBody(req);
    if (!isAuthorized()) return unauthorized(res);
    if (!body) return reply(res, 413, {});
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return isAuthorized() ? invalid() : unauthorized(res);
  }
  if (!isLinkRequest(payload)) return invalid();
  // Phones paired before each had its own key share one, which can't be revoked per phone.
  if (phoneId === null) return reply(res, 200, { error: 'Pair this iPhone again to link Spillways.' });
  if (!link) return reply(res, 200, { error: 'This Spillway runs headless, so it can’t control others. Choose a desktop.' });
  let result: MobileLinkReply;
  try {
    result = await link(payload.link);
  } catch (error) {
    result = { error: error instanceof Error ? error.message : String(error) };
  }
  return isAuthorized() ? reply(res, 200, result) : unauthorized(res);
}

async function acceptDismissEarlyResets(
  req: IncomingMessage, res: ServerResponse, dismiss: DismissEarlyResetsFromPhone, isAuthorized: () => boolean,
): Promise<void> {
  const invalid = () => reply(res, 400, { error: 'Invalid early-reset dismissal request.' });
  let payload: unknown;
  try {
    const body = await readPostBody(req, MAX_DISMISSAL_BYTES);
    if (!isAuthorized()) return unauthorized(res);
    if (!body) return reply(res, 413, {});
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return isAuthorized() ? invalid() : unauthorized(res);
  }
  const items = (payload as Partial<MobileDismissEarlyResetsRequest> | null)?.items;
  if (!Array.isArray(items)) return invalid();
  let result: MobileDismissEarlyResetsReply;
  try {
    result = { dismissed: await dismiss(items) };
  } catch (error) {
    result = { error: error instanceof Error ? error.message : String(error) };
  }
  return isAuthorized() ? reply(res, 200, result) : unauthorized(res);
}

async function acceptPushToken(
  req: IncomingMessage, res: ServerResponse, registerPushToken: RegisterPushTokenFromPhone, phoneId: string | null, isAuthorized: () => boolean,
): Promise<void> {
  const invalid = () => reply(res, 400, { error: 'Invalid push token request.' });
  let payload: unknown;
  try {
    const body = await readPostBody(req);
    if (!isAuthorized()) return unauthorized(res);
    if (!body) return reply(res, 413, {});
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return isAuthorized() ? invalid() : unauthorized(res);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return invalid();
  try {
    await registerPushToken(payload as MobilePushTokenRequest, phoneId, isAuthorized);
    return isAuthorized() ? reply(res, 200, null) : unauthorized(res);
  } catch {
    return isAuthorized() ? invalid() : unauthorized(res);
  }
}

export async function startMobileServer(
  port: number,
  access: { authorize: (header: string) => string | null | false; confirm: (header: string, invitation: string) => Promise<boolean> },
  overview: (range: MobileRange) => Promise<MobileSnapshot>,
  ui?: MobileUIBundle | (() => MobileUIBundle | Promise<MobileUIBundle>),
  register?: ActivityRegister,
  spendReset?: SpendReset,
  about?: (phoneId: string | null) => MobileDesktopInfo,
  link?: LinkFromPhone,
  dismissEarlyResets?: DismissEarlyResetsFromPhone,
  registerPushToken?: RegisterPushTokenFromPhone,
) {
  const desktopId = randomUUID();
  const staticUI = ui && typeof ui !== 'function' ? versionUI(ui) : undefined;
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
    if (caller === false) return unauthorized(res);
    if (req.method === 'POST') {
      const isAuthorized = () => access.authorize(authorization) === caller;
      if (register && req.url === ACTIVITY_PATH) {
        void acceptRegistration(req, res, register, caller, isAuthorized);
        return;
      }
      if (spendReset && req.url === MOBILE_RESET_CREDIT_PATH) {
        void acceptResetCredit(req, res, desktopId, spendReset, isAuthorized);
        return;
      }
      if (dismissEarlyResets && req.url === MOBILE_DISMISS_EARLY_RESETS_PATH) {
        void acceptDismissEarlyResets(req, res, dismissEarlyResets, isAuthorized);
        return;
      }
      if (registerPushToken && req.url === MOBILE_PUSH_TOKEN_PATH) {
        void acceptPushToken(req, res, registerPushToken, caller, isAuthorized);
        return;
      }
    }
    if (req.method === 'POST' && req.url === MOBILE_LINK_PATH) {
      void acceptLink(req, res, link, caller, () => access.authorize(authorization) === caller);
      return;
    }
    if (req.method !== 'GET') return reply(res, 405, { error: 'Use GET.' });
    if (!req.url?.startsWith('/')) return reply(res, 404, { error: 'Unknown path.' });
    const [pathname, search] = req.url.split('?', 2);
    if (pathname === MOBILE_UI_PATH) {
      const have = new URLSearchParams(search).get(MOBILE_UI_HAVE_PARAM);
      const sendUI = (bundle: MobileUIReply) => reply(res, 200, bundle.version === have ? { version: bundle.version } : bundle);
      if (staticUI) return sendUI(staticUI);
      if (typeof ui === 'function') {
        void Promise.resolve().then(() => ui()).then(versionUI).then(sendUI, (error: unknown) => {
          console.error('[mobile] ui read failed:', error);
          reply(res, 503, { error: 'Mobile UI is temporarily unavailable.' });
        });
        return;
      }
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
    void snapshot.then((data) => reply(res, 200, { ...data, desktopId, desktop: about?.(caller) }), (error: unknown) => {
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
