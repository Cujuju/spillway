import { generateKeyPairSync, verify } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import worker from './worker.mjs';

test('sends the selected quota bars as a signed ActivityKit update', async context => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const content = { quotaTime: 1, providers: [{ name: 'Claude', readings: [{ label: 'Week', remaining: 72 }] }] };
  const token = crypto.randomUUID().replaceAll('-', '');
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.push.apple.com/3/device/' + token);
    const [header, claims, signature] = options.headers.authorization.slice(7).split('.');
    assert.ok(verify('sha256', Buffer.from(header + '.' + claims), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
    assert.equal(options.headers['apns-topic'], 'com.cujuju.spillway.mobile.push-type.liveactivity');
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
