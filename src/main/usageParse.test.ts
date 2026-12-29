import { describe, expect, it } from 'vitest';
import { emailDomain, errorText, parseUsageSnapshot } from './usageParse';

const parseOne = (fields: Record<string, unknown>) =>
  parseUsageSnapshot({ strategy: 'soonest-reset', credentials: [{ id: 'a', provider: 'claude', ...fields }] }).credentials[0]!;
const labelOf = (fields: Record<string, unknown>) => parseOne(fields).label;

it('reads the rate-limit response timestamp independently of the quota snapshot', () => {
  const headers = { 'x-ratelimit-reset-tokens': '1m20s' };
  const at = '2026-12-02T00:00:00Z';
  const fields = { rate_limit_headers: headers, rate_limit_headers_observed_at: at, observed_at: '2026-12-02T01:00:00Z' };
  expect(parseOne(fields)).toMatchObject({ rateLimitHeaders: headers, rateLimitHeadersObservedAt: at, observedAt: fields.observed_at, windows: [] });
  for (const raw of [{}, { ...fields, rate_limit_headers: [] }, { ...fields, rate_limit_headers: { 'retry-after': 0 } }]) {
    const credential = parseOne(raw);
    expect(credential.id).toBe('a');
    expect(credential).not.toHaveProperty('rateLimitHeaders');
    expect(credential).not.toHaveProperty('rateLimitHeadersObservedAt');
  }
  for (const stamp of ['invalid', '1', null]) {
    expect(parseOne({ ...fields, rate_limit_headers_observed_at: stamp })).not.toHaveProperty('rateLimitHeadersObservedAt');
  }
});

describe('emailDomain', () => {
  it('is null without an email or domain', () => {
    expect(emailDomain(null)).toBeNull();
    expect(emailDomain('someone@')).toBeNull();
  });
});

describe('errorText', () => {
  it('reads the message from provider error bodies', () => {
    const anthropic = '{"type":"error","error":{"type":"rate_limit_error","message":"Rate limited."},"request_id":"req_1"}';
    expect(parseOne({ status_message: anthropic }).statusMessage).toBe('Rate limited.');
    expect(errorText('{"error":"bad key"}')).toBe('bad key');
    expect(errorText('{"message":"nope"}')).toBe('nope');
  });
  it('keeps plain text, invalid JSON and bodies without a message', () => {
    expect(errorText('unauthorized')).toBe('unauthorized');
    expect(errorText('{"error":')).toBe('{"error":');
    expect(errorText('{"code":1}')).toBe('{"code":1}');
    expect(errorText('')).toBeNull();
  });
});

describe('Claude overage window', () => {
  const overage = (fields: Record<string, unknown>) => ({ key: 'overage', label: 'Overage', scoped: true, ...fields });
  const keysOf = (provider: string, window: Record<string, unknown>) =>
    parseOne({ provider, windows: [{ key: 'five_hour', status: 'allowed', used_percent: 10 }, window] }).windows.map((w) => w.key);

  it('keeps it when it reports usage or a reset: pay-as-you-go is on', () => {
    expect(keysOf('claude', overage({ status: 'allowed' }))).toEqual(['five_hour', 'overage']);
    expect(keysOf('claude', overage({ status: 'rejected', used_percent: 100 }))).toEqual(['five_hour', 'overage']);
    expect(keysOf('claude', overage({ status: 'rejected', resets_at: '2026-12-01T00:00:00Z' }))).toEqual(['five_hour', 'overage']);
  });
  it('keeps a status-only rejection whose reason is a reached credit limit', () => {
    expect(keysOf('claude', overage({ status: 'rejected', disabled_reason: 'org_spend_cap_reached' }))).toEqual(['five_hour', 'overage']);
    expect(keysOf('claude', overage({ status: 'rejected', disabled_reason: 'out_of_credits' }))).toEqual(['five_hour', 'overage']);
  });
  it('drops a status-only rejection whose reason means pay-as-you-go is off or unknown', () => {
    for (const disabled_reason of ['org_level_disabled', 'org_level_disabled_until', 'member_zero_credit_limit', 'new_reason', null]) {
      expect(keysOf('claude', overage({ status: 'rejected', disabled_reason }))).toEqual(['five_hour']);
    }
  });
  it('keeps status-only rejections of other windows and providers', () => {
    expect(keysOf('claude', { key: 'seven_day', status: 'rejected' })).toEqual(['five_hour', 'seven_day']);
    expect(keysOf('codex', overage({ status: 'rejected' }))).toEqual(['five_hour', 'overage']);
  });
});

it('labels a credential by note, then email domain, then proxy label', () => {
  expect(labelOf({ email: 'someone@example.com', note: 'Work' })).toBe('Work');
  expect(labelOf({ email: 'someone@example.com', label: 'someone@example.com' })).toBe('example.com');
  expect(labelOf({ label: 'API key' })).toBe('API key');
});

it('orders credentials by normalized provider and id while preserving duplicate label numbers', () => {
  const credentials = [
    { id: 'a', provider: 'claude', email: 'one@example.org' },
    { id: '0', provider: 'Codex', email: 'three@example.org' },
    { id: 'B', provider: 'Claude', email: 'two@example.org' },
    { id: 'd', provider: 'claude', email: 'four@example.com' },
  ];
  const parsed = parseUsageSnapshot({ credentials }).credentials;
  expect(parsed.map(({ provider, id, label }) => ({ provider, id, label }))).toEqual([
    { provider: 'claude', id: 'B', label: 'example.org 2' },
    { provider: 'claude', id: 'a', label: 'example.org 1' },
    { provider: 'claude', id: 'd', label: 'example.com' },
    { provider: 'codex', id: '0', label: 'example.org' },
  ]);
  expect(parseUsageSnapshot({ credentials: credentials.toReversed() }).credentials).toEqual(parsed);
});

describe('credential refresh capability', () => {
  it('honors the proxy capability for Claude and Antigravity', () => {
    expect(parseOne({ can_refresh: false }).canRefresh).toBe(false);
    expect(parseOne({ provider: 'antigravity', can_refresh: true }).canRefresh).toBe(true);
    expect(parseOne({ provider: 'antigravity', can_refresh: false }).canRefresh).toBe(false);
  });

  it('falls back to enabled Claude and Codex logins when the capability is omitted', () => {
    expect(parseOne({}).canRefresh).toBe(true);
    expect(parseOne({ provider: 'Codex' }).canRefresh).toBe(true);
    expect(parseOne({ provider: 'antigravity' }).canRefresh).toBe(false);
    expect(parseOne({ disabled: true }).canRefresh).toBe(false);
    expect(parseOne({ api_key: { masked: '••••' } }).canRefresh).toBe(false);
  });
});

describe('windows and weight', () => {
  it('reads masked API-key identity and request counts without subscription limits', () => {
    const c = parseOne({ label: 'claude-apikey', api_key: { masked: 'sk-a…1234', success: 7, failed: 2 } });
    expect(c.apiKey).toEqual({ masked: 'sk-a…1234', success: 7, failed: 2 });
    expect(c.label).toBe('sk-a…1234');
    expect(c.windows).toEqual([]);
    expect(c.plan).toBeNull();
    expect(parseOne({}).apiKey).toBeNull();
    expect(parseOne({ api_key: { masked: '••••', success: -1, failed: 'invalid' } }).apiKey)
      .toEqual({ masked: '••••', success: 0, failed: 0 });
  });
  it('reads window length, scope, reset cadence and weight', () => {
    const c = parseOne({
      weight: 3,
      windows: [{ key: 'five_hour', used_percent: 12, duration_seconds: 18000, scoped: false, reset_cadence: 'on_use' }],
    });
    expect(c.weight).toBe(3);
    expect(c.windows[0]).toMatchObject({ durationMs: 18_000_000, scoped: false, resetCadence: 'on_use' });
  });
  it('falls back for older proxies: key-based length, unknown cadence, default weight', () => {
    const c = parseOne({ windows: [{ key: 'seven_day', used_percent: 40 }] });
    expect(c.weight).toBe(1);
    expect(c.windows[0]).toMatchObject({ durationMs: 604_800_000, resetCadence: null });
  });
  it('reads the plan, dropping a missing or non-positive multiplier', () => {
    expect(parseOne({ plan: { tier: 'default_claude_max_5x', label: 'Max 5x', multiplier: 5 } }).plan)
      .toEqual({ tier: 'default_claude_max_5x', label: 'Max 5x', multiplier: 5 });
    expect(parseOne({ plan: { tier: 'enterprise', multiplier: null } }).plan).toEqual({ tier: 'enterprise', label: 'enterprise', multiplier: null });
    expect(parseOne({}).plan).toBeNull();
  });
  it('reads reset credits, capping usable ones at the held count', () => {
    expect(parseOne({ reset_credits: { available: 1, applicable: 0, checked_at: '2026-10-26T12:00:00Z' } }).resetCredits)
      .toEqual({ available: 1, applicable: 0, checkedAt: '2026-10-26T12:00:00Z', expiries: [] });
    expect(parseOne({ reset_credits: { available: 1, applicable: 3, checked_at: 'x' } }).resetCredits?.applicable).toBe(1);
    expect(parseOne({ reset_credits: null }).resetCredits).toBeNull();
    expect(parseOne({ reset_credits: { available: 2, applicable: 0, checked_at: 'x', expiries: ['2026-12-01T08:30:00Z', 'soon', 3, '2026-11-06T23:38:22Z'] } }).resetCredits?.expiries)
      .toEqual(['2026-11-06T23:38:22Z', '2026-12-01T08:30:00Z']);
    expect(parseOne({}).resetCredits).toBeNull();
  });
  it('drops an unknown cadence', () => {
    expect(parseOne({ windows: [{ key: 'k', reset_cadence: 'monthly' }] }).windows[0]!.resetCadence).toBeNull();
  });
  it('preserves distinct reset grants and disables older-proxy unknown or malformed data', () => {
    const grant = { id: 'fable', label: 'Fable reset', scope: 'fable', available: 2, applicable: 2,
      expires_at: '2027-03-09T07:59:00Z', clears: ['five_hour', 'seven_day_overage_included'], gives_back_weekly: true, unavailable_reason: null };
    const credits = parseOne({ reset_credits: { available: 4, applicable: 4, checked_at: '2026-11-15T12:00:00Z', grants: [
      grant, { ...grant, id: 'general', scope: 'general', gives_back_weekly: false },
      { ...grant, id: 'unknown', scope: 'unknown' }, { ...grant, id: 'bad-expiry', expires_at: 'invalid' },
      { ...grant, id: '', available: 1 }, { ...grant, id: 'bad-count', available: -1 },
    ] } }).resetCredits!;
    expect(credits.grants).toHaveLength(4);
    expect(credits.grants![0]).toEqual({ id: 'fable', label: 'Fable reset', scope: 'fable', available: 2, applicable: 2,
      expiresAt: grant.expires_at, clears: grant.clears, givesBackWeekly: true, unavailableReason: null });
    expect(credits.grants![1]).toMatchObject({ id: 'general', scope: 'general', givesBackWeekly: false });
    expect(credits.grants![2]).toMatchObject({ scope: 'unknown', applicable: 0 });
    expect(credits.grants![3]).toMatchObject({ expiresAt: null, applicable: 0 });
    expect(parseOne({ reset_credits: { available: 1, checked_at: 'x', grants: null } }).resetCredits?.grants).toEqual([]);
  });
});

it('drops the empty Codex slot while weekly usage starts at zero and increases', () => {
  const at = '2026-12-26T22:55:19Z';
  const empty = { key: 'secondary', duration_seconds: null, used_percent: 0, observed_at: at, resets_at: at };
  for (const used of [0, 2]) {
    const weekly = { key: 'primary', duration_seconds: 604800, used_percent: used, observed_at: at, resets_at: '2027-01-02T22:45:54Z' };
    expect(parseOne({ provider: 'codex', windows: [empty, weekly] }).windows)
      .toMatchObject([{ key: 'primary', usedPercent: used, durationMs: 604800000 }]);
  }
  for (const patch of [{ status: 'rejected' }, { used_percent: 1 }, { resets_at: '2026-12-27T00:00:00Z' }]) {
    expect(parseOne({ provider: 'codex', windows: [{ ...empty, ...patch }] }).windows).toHaveLength(1);
  }
});

it('parses optional proxy-reported last_reset watermarks on windows', () => {
  const parsed = parseOne({
    provider: 'claude',
    windows: [{
      key: 'seven_day', label: 'Weekly', used_percent: 12, resets_at: '2027-01-02T22:43:55Z',
      last_reset: {
        detected_at: '2026-12-28T21:20:30Z',
        previous_reset_at: '2027-01-02T22:43:55Z',
        new_reset_at: '2027-01-02T22:43:55Z',
        previous_used_percent: 85,
        new_used_percent: 0,
      },
    }],
  });
  expect(parsed.windows[0]?.lastReset).toEqual({
    detectedAt: '2026-12-28T21:20:30Z',
    previousResetAt: '2027-01-02T22:43:55Z',
    newResetAt: '2027-01-02T22:43:55Z',
    previousUsedPercent: 85,
    newUsedPercent: 0,
  });
});
