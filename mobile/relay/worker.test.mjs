import { generateKeyPairSync, verify } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import worker from './worker.mjs';

const associationPath = '/.well-known/apple-app-site-association';
const teamId = 'TEAMID1234';
const requestPage = (path, method, env = { APNS_TEAM_ID: teamId }) => worker.fetch(new Request('https://spillway.cujuju.foo' + path, { method }), env);

test('associates only the pairing path with the Spillway iPhone app', async () => {
  const response = await requestPage(associationPath, 'GET');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(response.headers.get('cache-control'), 'public, max-age=3600');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(await response.json(), {
    applinks: { details: [{ appIDs: [teamId + '.com.cujuju.spillway'], components: [{ '/': '/pair' }] }] },
  });
});

test('serves no association without a team ID', async () => {
  assert.equal((await requestPage(associationPath, 'GET', {})).status, 503);
});

test('serves a static pairing fallback with privacy headers', async () => {
  const response = await requestPage('/pair?code=unused', 'GET');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'");
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const html = await response.text();
  assert.match(html, /<title>Pair with Spillway<\/title>/);
  assert.match(html, /scan the QR code again/);
  assert.match(html, /prefers-color-scheme: dark/);
  assert.doesNotMatch(html, /unused|<script\b/i);
});

test('supports HEAD and rejects unsupported methods on both pairing routes', async () => {
  for (const path of [associationPath, '/pair']) {
    const get = await requestPage(path, 'GET');
    const head = await requestPage(path, 'HEAD');
    assert.equal(head.status, 200);
    assert.deepEqual([...head.headers], [...get.headers]);
    assert.equal(await head.text(), '');
    const post = await requestPage(path, 'POST');
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
  }
});

test('sends the selected quota bars as a signed ActivityKit update', async context => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const content = { quotaTime: 1, providers: [{ name: 'Claude', readings: [{ label: 'Week', remaining: 72 }] }] };
  const token = crypto.randomUUID().replaceAll('-', '');
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.push.apple.com/3/device/' + token);
    const [header, claims, signature] = options.headers.authorization.slice(7).split('.');
    assert.ok(verify('sha256', Buffer.from(header + '.' + claims), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
    assert.equal(options.headers['apns-topic'], 'com.cujuju.spillway.push-type.liveactivity');
    assert.equal(options.headers['apns-push-type'], 'liveactivity');
    assert.deepEqual(JSON.parse(options.body).aps['content-state'], content);
    return new Response(null, { status: 200 });
  });
  const request = new Request('https://localhost/v1/activity', { method: 'POST', body: JSON.stringify({ token, content }) });
  const response = await worker.fetch(request, {
    PUSH_LIMIT: { limit: () => ({ success: true }) },
    APNS_KEY_ID: crypto.randomUUID(), APNS_TEAM_ID: crypto.randomUUID(),
    APNS_KEY_P8: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  });
  assert.equal(response.status, 204);
});

test('starts a Live Activity from a push-to-start token', async context => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const content = { quotaTime: 1, providers: [{ name: 'Codex', readings: [{ label: '5h', remaining: 40 }] }] };
  const token = crypto.randomUUID().replaceAll('-', '');
  const origin = crypto.randomUUID().toUpperCase();
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.sandbox.push.apple.com/3/device/' + token);
    assert.equal(options.headers['apns-priority'], '10');
    const { aps } = JSON.parse(options.body);
    assert.equal(aps.event, 'start');
    assert.equal(aps['attributes-type'], 'QuotaAttributes');
    assert.deepEqual(aps.attributes, { origin, startedAt: aps.timestamp });
    assert.equal(aps['input-push-token'], 1);
    assert.equal(typeof aps.alert.title, 'string');
    assert.deepEqual(aps['content-state'], content);
    return new Response(null, { status: 200 });
  });
  const request = new Request('https://localhost/v1/activity', { method: 'POST', body: JSON.stringify({ token, sandbox: true, start: true, origin, content }) });
  const response = await worker.fetch(request, {
    PUSH_LIMIT: { limit: () => ({ success: true }) },
    APNS_KEY_ID: crypto.randomUUID(), APNS_TEAM_ID: crypto.randomUUID(),
    APNS_KEY_P8: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  });
  assert.equal(response.status, 204);
});

test('drops a start origin that is not a UUID', async context => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const content = { quotaTime: 1, providers: [{ name: 'Codex', readings: [{ label: '5h', remaining: 40 }] }] };
  const token = crypto.randomUUID().replaceAll('-', '');
  context.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { aps } = JSON.parse(options.body);
    assert.deepEqual(aps.attributes, { startedAt: aps.timestamp });
    return new Response(null, { status: 200 });
  });
  const request = new Request('https://localhost/v1/activity', { method: 'POST', body: JSON.stringify({ token, start: true, origin: 'x'.repeat(36), content }) });
  const response = await worker.fetch(request, {
    PUSH_LIMIT: { limit: () => ({ success: true }) },
    APNS_KEY_ID: crypto.randomUUID(), APNS_TEAM_ID: crypto.randomUUID(),
    APNS_KEY_P8: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  });
  assert.equal(response.status, 204);
});

test('ends a Live Activity and dismisses it at once', async context => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const content = { quotaTime: 1, providers: [{ name: 'Claude', readings: [{ label: '5h', remaining: 59 }] }] };
  const token = crypto.randomUUID().replaceAll('-', '');
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.push.apple.com/3/device/' + token);
    assert.equal(options.headers['apns-priority'], '10');
    const { aps } = JSON.parse(options.body);
    assert.equal(aps.event, 'end');
    assert.equal(aps['dismissal-date'], aps.timestamp);
    assert.deepEqual(aps['content-state'], content);
    assert.equal(aps.attributes, undefined);
    return new Response(null, { status: 200 });
  });
  const request = new Request('https://localhost/v1/activity', { method: 'POST', body: JSON.stringify({ token, end: true, content }) });
  const response = await worker.fetch(request, {
    PUSH_LIMIT: { limit: () => ({ success: true }) },
    APNS_KEY_ID: crypto.randomUUID(), APNS_TEAM_ID: crypto.randomUUID(),
    APNS_KEY_P8: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  });
  assert.equal(response.status, 204);
});

test('delivers an early-reset alert on a Live Activity update at high priority', async context => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const earlyReset = {
    title: 'Claude reset early',
    body: 'Weekly reset 2d early',
    detectedAt: 1700000000,
    items: [{ provider: 'claude', accountKey: 'abc123', windowKey: 'seven_day', resetAt: 1700600000000, detectedAt: 1700000000000, inPlace: true }],
  };
  const content = { quotaTime: 1, providers: [{ name: 'Claude', readings: [{ label: 'Week', remaining: 100 }] }], earlyReset };
  const token = crypto.randomUUID().replaceAll('-', '');
  const env = {
    PUSH_LIMIT: { limit: () => ({ success: true }) },
    APNS_KEY_ID: crypto.randomUUID(), APNS_TEAM_ID: crypto.randomUUID(),
    APNS_KEY_P8: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  };
  context.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.headers['apns-priority'], '10');
    const { aps } = JSON.parse(options.body);
    assert.deepEqual(aps.alert, { title: earlyReset.title, body: earlyReset.body, sound: 'default' });
    assert.deepEqual(aps['content-state'].earlyReset, earlyReset);
    return new Response(null, { status: 200 });
  });
  const response = await worker.fetch(new Request('https://localhost/v1/activity', {
    method: 'POST',
    body: JSON.stringify({ token, content, alert: { title: earlyReset.title, body: earlyReset.body } }),
  }), env);
  assert.equal(response.status, 204);

  context.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.headers['apns-priority'], '10');
    const { aps } = JSON.parse(options.body);
    assert.deepEqual(aps.alert, { title: earlyReset.title, body: earlyReset.body });
    return new Response(null, { status: 200 });
  });
  const silentRes = await worker.fetch(new Request('https://localhost/v1/activity', {
    method: 'POST',
    body: JSON.stringify({ token, content, alert: { title: earlyReset.title, body: earlyReset.body, sound: false } }),
  }), env);
  assert.equal(silentRes.status, 204);

  // Push-to-start during an active early reset uses the early-reset copy quietly instead of generic restart copy.
  context.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { aps } = JSON.parse(options.body);
    assert.equal(aps.event, 'start');
    assert.deepEqual(aps.alert, { title: earlyReset.title, body: earlyReset.body });
    return new Response(null, { status: 200 });
  });
  const startRes = await worker.fetch(new Request('https://localhost/v1/activity', {
    method: 'POST',
    body: JSON.stringify({ token, start: true, content }),
  }), env);
  assert.equal(startRes.status, 204);
});

test('sends a standard APNs alert push notification via /v1/push', async context => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const token = crypto.randomUUID().replaceAll('-', '');
  const earlyResets = [{ provider: 'claude', accountKey: 'abc123', windowKey: 'seven_day', resetAt: 1700600000000 }];
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.sandbox.push.apple.com/3/device/' + token);
    assert.equal(options.headers['apns-topic'], 'com.cujuju.spillway');
    assert.equal(options.headers['apns-push-type'], 'alert');
    assert.equal(options.headers['apns-priority'], '10');
    assert.equal(options.headers['apns-collapse-id'], 'early-reset-1');
    const body = JSON.parse(options.body);
    assert.deepEqual(body.aps, { alert: { title: 'Claude reset early', body: 'Weekly reset 2d early' }, sound: 'default', category: 'EARLY_RESET' });
    assert.deepEqual(body.earlyResets, earlyResets);
    return new Response(null, { status: 200 });
  });
  const request = new Request('https://localhost/v1/push', {
    method: 'POST',
    body: JSON.stringify({
      token, sandbox: true, title: 'Claude reset early', body: 'Weekly reset 2d early',
      category: 'EARLY_RESET', collapseId: 'early-reset-1', data: { earlyResets },
    }),
  });
  const response = await worker.fetch(request, {
    PUSH_LIMIT: { limit: () => ({ success: true }) },
    APNS_KEY_ID: crypto.randomUUID(), APNS_TEAM_ID: crypto.randomUUID(),
    APNS_KEY_P8: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  });
  assert.equal(response.status, 204);
});
