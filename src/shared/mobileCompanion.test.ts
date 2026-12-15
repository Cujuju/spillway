import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { encodeMobilePairing, MOBILE_LAN_HOSTS_MAX, MOBILE_REQUEST_TIMEOUT_MS, mobileLanHosts, mobilePairingUrl, type MobilePairing } from './mobileCompanion';
import {
  DASHBOARD_FIVE_HOUR_GRAPH_SECTION,
  DASHBOARD_POOLS_SECTION,
  DASHBOARD_WEEKLY_GRAPH_SECTION,
  DEFAULT_ACTIVITY_RELAY_URL,
  MAX_COLLAPSED_GRAPHS,
  MAX_DASHBOARD_SECTIONS,
  defaultDashboardSections,
  normalizeActivityRelayUrl,
  normalizeActivityStyle,
  normalizeDisplayOrder,
  orderAccounts,
  orderDashboardSections,
  orderProviderQuotaPools,
  orderProviders,
  providerSectionId,
  providersFromSections,
  quotaActivityContent,
  quotaWindowID,
  sectionProviderId,
} from './mobileQuotaActivity';
import { normalizeSettings } from './settings';

const PREFIX = 'spillway1.';

it('matches the phone transport request timeout', () => {
  const transport = readFileSync(new URL('../../mobile/transport/transport.go', import.meta.url), 'utf8');
  const seconds = /\bRequestTimeout\s*=\s*(\d+)\s*\*\s*time\.Second\b/.exec(transport)?.[1];
  expect(Number(seconds)).toBe(MOBILE_REQUEST_TIMEOUT_MS / 1000);
});

describe('mobileLanHosts', () => {
  const v4 = (address: string, internal = false) => ({ address, family: 'IPv4', internal });

  it('keeps LAN IPv4 addresses and drops loopback, IPv6, link-local and Tailscale space', () => {
    expect(mobileLanHosts({
      lo0: [v4('127.0.0.1', true)],
      en0: [v4('192.168.1.20'), { address: 'fe80::1', family: 'IPv6', internal: false }, v4('169.254.3.4')],
      utun4: [v4('100.101.102.103')],
      en1: [v4('10.0.0.5'), v4('100.128.0.1')],
    })).toEqual(['192.168.1.20', '10.0.0.5', '100.128.0.1']);
  });

  it('caps the list a pairing code carries', () => {
    const many = Array.from({ length: MOBILE_LAN_HOSTS_MAX + 2 }, (_, index) => v4(`192.168.1.${index + 1}`));
    expect(mobileLanHosts({ en0: many })).toHaveLength(MOBILE_LAN_HOSTS_MAX);
  });
});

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

describe('mobile Dashboard display order', () => {
  it('orders available sections by saved ids and extracts the provider order', () => {
    const claude = providerSectionId('claude');
    const codex = providerSectionId('codex');
    const available = defaultDashboardSections(['claude', 'codex'], true, true);
    expect(available).toEqual(['pools', 'graph:weekly', 'graph:5h', 'provider:claude', 'provider:codex']);
    expect(defaultDashboardSections(['claude'], false, false)).toEqual([DASHBOARD_POOLS_SECTION, claude]);
    expect(defaultDashboardSections([], false, true)).toEqual([DASHBOARD_POOLS_SECTION, DASHBOARD_FIVE_HOUR_GRAPH_SECTION]);
    const ordered = orderDashboardSections(available, [codex, 'missing', codex, DASHBOARD_WEEKLY_GRAPH_SECTION]);
    expect(ordered).toEqual([codex, DASHBOARD_WEEKLY_GRAPH_SECTION, DASHBOARD_POOLS_SECTION, DASHBOARD_FIVE_HOUR_GRAPH_SECTION, claude]);
    expect(orderDashboardSections(available)).toEqual(available);
    expect(providersFromSections([...ordered, codex, 'provider:'])).toEqual(['codex', 'claude']);
    expect(sectionProviderId(claude)).toBe('claude');
    expect(sectionProviderId(DASHBOARD_WEEKLY_GRAPH_SECTION)).toBeNull();
    expect(sectionProviderId('provider:')).toBeNull();
  });

  it('round-trips section and collapse preferences and omits empty fields', () => {
    const order = normalizeDisplayOrder({
      providers: ['claude'], accounts: { claude: ['account'] }, poolStyle: 'bands',
      sections: [DASHBOARD_WEEKLY_GRAPH_SECTION, '', 42, DASHBOARD_WEEKLY_GRAPH_SECTION, DASHBOARD_POOLS_SECTION],
      collapsedGraphs: [DASHBOARD_WEEKLY_GRAPH_SECTION, null, DASHBOARD_WEEKLY_GRAPH_SECTION, ''],
    });
    expect(order).toEqual({
      providers: ['claude'], accounts: { claude: ['account'] }, poolStyle: 'bands',
      sections: [DASHBOARD_WEEKLY_GRAPH_SECTION, DASHBOARD_POOLS_SECTION], collapsedGraphs: [DASHBOARD_WEEKLY_GRAPH_SECTION],
    });
    expect(normalizeDisplayOrder(JSON.parse(JSON.stringify(order)))).toEqual(order);
    expect(normalizeDisplayOrder({ sections: [], collapsedGraphs: [''] })).toEqual({ providers: [], accounts: {} });
  });

  it('caps unique section and collapse ids at their respective limits', () => {
    const sections = Array.from({ length: MAX_DASHBOARD_SECTIONS + 1 }, (_, i) => providerSectionId(String(i)));
    const collapsedGraphs = Array.from({ length: MAX_COLLAPSED_GRAPHS + 1 }, (_, i) => `graph:${i}`);
    expect(normalizeDisplayOrder({
      sections: [sections[0], ...sections], collapsedGraphs: [collapsedGraphs[0], ...collapsedGraphs],
    })).toEqual({
      providers: [], accounts: {},
      sections: sections.slice(0, MAX_DASHBOARD_SECTIONS), collapsedGraphs: collapsedGraphs.slice(0, MAX_COLLAPSED_GRAPHS),
    });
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

  it.each<[number, number | null]>([[100.00000000000001, 100], [-Number.EPSILON, 0], [-0, 0], [NaN, null]])(
    'normalizes a pooled reading of %s to %s',
    (remaining, expected) => {
      const content = quotaActivityContent({
        quotaAt: null,
        providerQuotaPools: [{ provider: 'claude', columns: [{ label: '5-hour', pool: { remaining, accounts: 2 } }] }],
      }, []);
      expect(content.providers[0]?.readings[0]?.remaining).toBe(expected);
    },
  );

  it('orders providers, accounts, and quota pools by saved order with fallback to defaults', () => {
    expect(normalizeDisplayOrder({
      providers: ['codex', 'codex', '', 42, 'claude'],
      accounts: { claude: ['a2', 'a2', 'a1'], empty: [] },
      poolStyle: 'bars',
      accountStyle: 'invalid',
    })).toEqual({ providers: ['codex', 'claude'], accounts: { claude: ['a2', 'a1'] }, poolStyle: 'bars' });
    expect(orderProviders(['claude', 'codex', 'antigravity'], ['antigravity', 'missing', 'claude']))
      .toEqual(['antigravity', 'claude', 'codex']);
    expect(orderAccounts([
      { id: 'a1', label: 'first@example.com' },
      { id: 'a2', label: 'second@example.com' },
      { id: 'a3', label: 'third@example.com' },
    ], ['second@example.com', 'a3']).map((a) => a.id)).toEqual(['a2', 'a3', 'a1']);

    const cols = [{ label: 'Week', pool: { remaining: 50, accounts: 1 } }];
    const orderedPools = orderProviderQuotaPools([
      { provider: 'claude', columns: cols },
      { provider: 'antigravity', id: 'antigravity:gemini', label: 'Gemini', columns: cols },
      { provider: 'antigravity', id: 'antigravity:thirdParty', label: 'Claude & GPT', columns: cols },
      { provider: 'codex', columns: cols },
    ], ['codex', 'antigravity']);
    expect(orderedPools.map((r) => r.id ?? r.provider)).toEqual(['codex', 'antigravity:gemini', 'antigravity:thirdParty', 'claude']);

    const content = quotaActivityContent({ quotaAt: null, providerQuotaPools: orderedPools }, [], ['antigravity', 'claude']);
    expect(content.providers.map((p) => p.name)).toEqual(['Gemini', 'Claude & GPT', 'Claude', 'Codex']);
    expect(content.style).toBeUndefined();

    expect(normalizeActivityStyle('bands')).toBe('bands');
    expect(normalizeActivityStyle('other')).toBe('bars');
    expect(quotaActivityContent({ quotaAt: null, providerQuotaPools: orderedPools }, [], undefined, 'bands').style).toBe('bands');
  });
});
