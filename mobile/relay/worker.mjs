// Adapted from RX Ledger's Cloudflare Worker APNs sender.
const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const jsonPart = value => encode(new TextEncoder().encode(JSON.stringify(value)));
const lifetimeSeconds = 50 * 60;
let cached;

async function sign(env, now) {
  const header = jsonPart({ alg: 'ES256', kid: env.APNS_KEY_ID });
  const claims = jsonPart({ iss: env.APNS_TEAM_ID, iat: now });
  const pem = env.APNS_KEY_P8.replace(/-----[^-]+-----/g, '').replace(/\s/g, '');
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), c => c.charCodeAt(0)),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const input = header + '.' + claims;
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(input));
  return input + '.' + encode(signature);
}

function validEarlyResetItem(item) {
  return item && typeof item.provider === 'string' && item.provider.length > 0 && item.provider.length <= 64 &&
    typeof item.accountKey === 'string' && item.accountKey.length > 0 && item.accountKey.length <= 128 &&
    typeof item.windowKey === 'string' && item.windowKey.length > 0 && item.windowKey.length <= 128 &&
    typeof item.resetAt === 'number' && Number.isFinite(item.resetAt) && item.resetAt > 0 &&
    (item.detectedAt === undefined || (typeof item.detectedAt === 'number' && Number.isFinite(item.detectedAt) && item.detectedAt > 0)) &&
    (item.inPlace === undefined || typeof item.inPlace === 'boolean');
}

function validEarlyReset(er) {
  return er === undefined || (er && typeof er.title === 'string' && er.title.length > 0 && er.title.length <= 160 &&
    typeof er.body === 'string' && er.body.length > 0 && er.body.length <= 320 &&
    typeof er.detectedAt === 'number' && Number.isFinite(er.detectedAt) &&
    Array.isArray(er.items) && er.items.length > 0 && er.items.length <= 8 && er.items.every(validEarlyResetItem));
}

function validAlert(alert) {
  return alert === undefined || (alert && typeof alert.title === 'string' && alert.title.length > 0 && alert.title.length <= 160 &&
    typeof alert.body === 'string' && alert.body.length > 0 && alert.body.length <= 320 &&
    (alert.sound === undefined || typeof alert.sound === 'boolean'));
}

function valid(content) {
  return content && (content.quotaTime === null || Number.isFinite(content.quotaTime)) &&
    Array.isArray(content.providers) && content.providers.every(p => p && typeof p.name === 'string' &&
      Array.isArray(p.readings) && p.readings.every(r => r && typeof r.label === 'string' &&
        (r.remaining === null || Number.isFinite(r.remaining) && r.remaining >= 0 && r.remaining <= 100))) &&
    validEarlyReset(content.earlyReset);
}

const empty = status => new Response(null, { status });

const association = teamId => JSON.stringify({
  applinks: { details: [{ appIDs: [teamId + '.com.cujuju.spillway'], components: [{ '/': '/pair' }] }] },
});

const pairingPage = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pair with Spillway</title>
<style>
  :root { color-scheme: light; }
  @media (prefers-color-scheme: dark) { :root { color-scheme: dark; } }
  body { background: Canvas; color: CanvasText; font: 1.125rem/1.5 system-ui, sans-serif; }
  main { max-width: 36rem; margin: 10vh auto; padding: 0 1rem; }
  h1 { line-height: 1.2; }
</style>
<main>
  <h1>Pair with Spillway</h1>
  <p>This link pairs Spillway on your iPhone with Spillway desktop.</p>
  <p>Install or open Spillway on your iPhone, then scan the QR code again. You can also copy the pairing code from Spillway desktop and paste it into Spillway’s Settings on your iPhone.</p>
</main>
</html>`;

function staticPage(request, body, headers) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  return new Response(request.method === 'HEAD' ? null : body, {
    headers: { ...headers, 'X-Content-Type-Options': 'nosniff' },
  });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/.well-known/apple-app-site-association') {
      // iOS caches this file, so never serve one naming the wrong app.
      if (!env.APNS_TEAM_ID) return empty(503);
      return staticPage(request, association(env.APNS_TEAM_ID), {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=3600',
      });
    }
    if (path === '/pair') {
      return staticPage(request, pairingPage, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      });
    }
    if (path !== '/v1/activity' && path !== '/v1/push') return empty(404);
    if (request.method !== 'POST') return empty(405);
    const { success } = await env.PUSH_LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' });
    if (!success) return empty(429);
    if (!request.body) return empty(400);
    const reader = request.body.getReader();
    const bytes = new Uint8Array(8192);
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) { await reader.cancel(); return empty(413); }
      bytes.set(value, size);
      size += value.length;
    }
    let input;
    try { input = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size))); } catch { return empty(400); }
    if (!input || typeof input.token !== 'string' || !/^(?:[a-f0-9]{2}){1,512}$/.test(input.token)) return empty(400);
    const now = Math.floor(Date.now() / 1000);
    let payload;
    let headers;
    if (path === '/v1/push') {
      if (typeof input.title !== 'string' || !input.title || input.title.length > 160 ||
          typeof input.body !== 'string' || !input.body || input.body.length > 320) return empty(400);
      const earlyResets = input.data?.earlyResets;
      if (earlyResets !== undefined && (!Array.isArray(earlyResets) || earlyResets.length > 8 || !earlyResets.every(validEarlyResetItem))) return empty(400);
      const category = typeof input.category === 'string' && /^[A-Z0-9_]{1,40}$/.test(input.category) ? input.category : undefined;
      const collapseId = typeof input.collapseId === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(input.collapseId) ? input.collapseId : undefined;
      const aps = { alert: { title: input.title, body: input.body }, sound: 'default', ...(category ? { category } : {}) };
      payload = JSON.stringify({ aps, ...(earlyResets ? { earlyResets } : {}) });
      headers = {
        'apns-topic': 'com.cujuju.spillway',
        'apns-push-type': 'alert',
        'apns-priority': '10',
        ...(collapseId ? { 'apns-collapse-id': collapseId } : {}),
      };
    } else {
      if (!valid(input.content) || !validAlert(input.alert)) return empty(400);
      // A start goes to the app's push-to-start token and asks iOS for the new activity's update token.
      const start = input.start === true;
      // An end removes the activity from the Lock Screen at once, before the desktop starts its replacement.
      const end = !start && input.end === true;
      // `origin` lets the app refuse starts from a desktop it isn't bound to.
      const origin = typeof input.origin === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(input.origin) ? input.origin : undefined;
      // `startedAt` travels with the activity, so the desktop can count iOS's lifetime limit from the real start.
      const aps = start
        ? { timestamp: now, event: 'start', 'content-state': input.content, 'attributes-type': 'QuotaAttributes',
          attributes: { ...(origin ? { origin } : {}), startedAt: now },
          alert: input.content.earlyReset
            ? { title: input.content.earlyReset.title, body: input.content.earlyReset.body }
            : { title: 'Spillway', body: 'Quota bars are back on your Lock Screen.' },
          'input-push-token': 1 }
        : end ? { timestamp: now, event: 'end', 'content-state': input.content, 'dismissal-date': now }
        : { timestamp: now, event: 'update', 'content-state': input.content,
          ...(input.alert ? { alert: { title: input.alert.title, body: input.alert.body, ...(input.alert.sound === false ? {} : { sound: 'default' }) } } : {}) };
      payload = JSON.stringify({ aps });
      headers = {
        'apns-topic': 'com.cujuju.spillway.push-type.liveactivity',
        'apns-push-type': 'liveactivity',
        'apns-priority': start || end || input.alert || input.content.earlyReset ? '10' : '5',
      };
    }
    if (new TextEncoder().encode(payload).length > 4096) return empty(413);
    try {
      if (!cached || now >= cached.expires || cached.kid !== env.APNS_KEY_ID) {
        cached = { token: sign(env, now), expires: now + lifetimeSeconds, kid: env.APNS_KEY_ID };
      }
      const host = input.sandbox === true ? 'api.sandbox.push.apple.com' : 'api.push.apple.com';
      const result = await fetch('https://' + host + '/3/device/' + input.token, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000), body: payload,
        headers: { authorization: 'bearer ' + await cached.token, ...headers, 'content-type': 'application/json' },
      });
      if (result.ok) return empty(204);
      if (result.status === 410 || (await result.json()).reason === 'BadDeviceToken') return empty(410);
      return empty(502);
    } catch { cached = undefined; return empty(503); }
  },
};
