import { describe, expect, it } from 'vitest';
import { encodeMobilePairing, mobilePairingUrl, type MobilePairing } from './mobileCompanion';
import { DEFAULT_ACTIVITY_RELAY_URL, normalizeActivityRelayUrl, quotaActivityContent, quotaWindowID } from './mobileQuotaActivity';
import { normalizeSettings } from './settings';

const PREFIX = 'spillway1.';

describe('encodeMobilePairing', () => {
  it('encodes a non-ASCII desktop name as UTF-8 JSON in base64url', () => {
    const pairing: MobilePairing = { version: 1, transport: 'tailcat', address: 'tcExample', token: 'a'.repeat(43), name: 'Café-Büro' };
    const code = encodeMobilePairing(pairing);
    expect(code.startsWith(PREFIX)).toBe(true);
    expect(code.slice(PREFIX.length)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(JSON.parse(Buffer.from(code.slice(PREFIX.length), 'base64url').toString('utf8'))).toEqual(pairing);
  });

  it('puts the encoded pairing code in the Universal Link fragment', () => {
    const pairing: MobilePairing = { version: 1, transport: 'tailcat', address: 'tcExample', token: 'a'.repeat(43) };
    const code = encodeMobilePairing(pairing);
    const url = new URL(mobilePairingUrl(code));
    expect(url.search).toBe('');
    expect(url.hash).toBe('#' + code);
    url.hash = '';
    expect(url.href).toBe('https://spillway.cujuju.foo/pair');
  });
});

describe('mobileQuotaActivity', () => {
  it('accepts HTTPS relay URLs and rejects HTTP, credentials, fragments, or garbage', () => {
    expect(normalizeActivityRelayUrl(`  ${DEFAULT_ACTIVITY_RELAY_URL}  `)).toBe(DEFAULT_ACTIVITY_RELAY_URL);
    expect(normalizeActivityRelayUrl('https://relay.example.com/v1/activity')).toBe('https://relay.example.com/v1/activity');
    expect(normalizeActivityRelayUrl('http://spillway.cujuju.foo/v1/activity')).toBeNull();
    expect(normalizeActivityRelayUrl('https://user:pass@spillway.cujuju.foo/v1/activity')).toBeNull();
    expect(normalizeActivityRelayUrl('https://spillway.cujuju.foo/v1/activity#frag')).toBeNull();
    expect(normalizeActivityRelayUrl('')).toBeNull();
    expect(normalizeActivityRelayUrl('not a url')).toBeNull();
  });

  it('normalizes mobile.activityRelayUrl in settings with default fallback', () => {
    expect(normalizeSettings({}).mobile.activityRelayUrl).toBe(DEFAULT_ACTIVITY_RELAY_URL);
    expect(normalizeSettings({ mobile: { activityRelayUrl: 'http://insecure.example/v1' } }).mobile.activityRelayUrl).toBe(DEFAULT_ACTIVITY_RELAY_URL);
    expect(normalizeSettings({ mobile: { activityRelayUrl: 'https://custom.example/v1/activity' } }).mobile.activityRelayUrl).toBe('https://custom.example/v1/activity');
  });

  it('filters hidden provider windows and converts quotaAt to epoch seconds', () => {
    const hidden = [quotaWindowID('claude', 'Weekly')];
    const content = quotaActivityContent({
      quotaAt: '2026-12-01T12:00:00.000Z',
      providerQuotaPools: [
        { provider: 'claude', columns: [{ label: '5-hour', pool: { remaining: 82, accounts: 2 } }, { label: 'Weekly', pool: { remaining: 40, accounts: 2 } }] },
      ],
    }, hidden);
    expect(content).toEqual({
      providers: [{ name: 'Claude', provider: 'claude', readings: [{ label: '5-hour', remaining: 82 }] }],
      quotaTime: Date.parse('2026-12-01T12:00:00.000Z') / 1000,
    });
  });

  it('filters each Antigravity family independently while preserving its provider identity', () => {
    const columns = [{ label: '5h', pool: { remaining: 82, accounts: 1 } }, { label: 'Week', pool: null }];
    const content = quotaActivityContent({
      quotaAt: null,
      providerQuotaPools: [
        { provider: 'antigravity', id: 'antigravity:gemini', label: 'Gemini', columns },
        { provider: 'antigravity', id: 'antigravity:thirdParty', label: 'Claude & GPT', columns },
      ],
    }, [quotaWindowID('antigravity:gemini', '5h'), quotaWindowID('antigravity:thirdParty', 'Week')]);
    expect(content.providers).toEqual([
      { name: 'Gemini', provider: 'antigravity', readings: [{ label: 'Week', remaining: null }] },
      { name: 'Claude & GPT', provider: 'antigravity', readings: [{ label: '5h', remaining: 82 }] },
    ]);
  });

  it.each<[number, number | null]>([[100.00000000000001, 100], [-Number.EPSILON, 0], [-0, 0], [NaN, null], [Infinity, null]])(
    'normalizes a pooled reading of %s to %s',
    (remaining, expected) => {
      const content = quotaActivityContent({
        quotaAt: null,
        providerQuotaPools: [{ provider: 'claude', columns: [{ label: '5-hour', pool: { remaining, accounts: 2 } }] }],
      }, []);
      expect(content.providers[0]?.readings[0]?.remaining).toBe(expected);
    },
  );
});
