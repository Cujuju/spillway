import { afterEach, describe, expect, it } from 'vitest';
import { billingTier, cheapestModel, installCatalogPrices, listedPrices, priceAt, priceTableSnapshot, promptTokens, repriceStart, reportsCacheWrites, tokenCost, tokenCostBreakdown, uncachedInputTokens } from './modelPrices';

describe('price table changes', () => {
  const old = { from: null, rates: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 } };
  const current = { ...old, from: '2026-10-07', rates: { ...old.rates, cacheRead: 0.1 } };
  const table = (history: unknown[]) => JSON.stringify({ model: history });
  it('ignores unchanged effective prices and redundant breakpoints', () => {
    expect(repriceStart(priceTableSnapshot(), priceTableSnapshot()).size).toBe(0);
    expect(repriceStart(table([old]), table([old, { ...old, from: current.from }])).size).toBe(0);
  });
  it('finds a later rate change', () => {
    expect([...repriceStart(table([old]), table([old, current]))]).toEqual([['model', current.from]]);
  });
  it('marks additions, removals, missing snapshots and null-entry edits for all dates', () => {
    for (const [prev, next] of [['{}', table([old])], [table([old]), '{}'], [null, table([old])], [table([old]), table([{ ...current, from: null }])]]) {
      expect([...repriceStart(prev!, next!)]).toEqual([['model', null]]);
    }
  });
});

describe('installCatalogPrices', () => {
  const rates = { input: 1, output: 2, cacheRead: 1, cacheWrite: 1, cacheWriteLong: 1 };
  const counts = { inputTokens: 1_000_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 };
  afterEach(() => installCatalogPrices({}));
  it('prices models the bundled table lacks and marks only them for repricing', () => {
    const before = priceTableSnapshot();
    installCatalogPrices({ 'gpt-9-test': [{ from: null, rates }] });
    expect(tokenCost('codex', 'gpt-9-test', '2026-11-24T00:00:00Z', counts)!.usd).toBeCloseTo(1);
    expect([...repriceStart(before, priceTableSnapshot())]).toEqual([['gpt-9-test', null]]);
  });
  it('prices each request at the catalog rate in effect that day and reprices only from the change', () => {
    installCatalogPrices({ 'gpt-9-test': [{ from: null, rates }] });
    const before = priceTableSnapshot();
    installCatalogPrices({ 'gpt-9-test': [{ from: null, rates }, { from: '2026-12-01', rates: { ...rates, input: 4 } }] });
    expect(tokenCost('codex', 'gpt-9-test', '2026-11-30T23:00:00Z', counts)!.usd).toBeCloseTo(1);
    expect(tokenCost('codex', 'gpt-9-test', '2026-12-01T01:00:00Z', counts)!.usd).toBeCloseTo(4);
    expect([...repriceStart(before, priceTableSnapshot())]).toEqual([['gpt-9-test', '2026-12-01']]);
  });
  it('keeps bundled entries over the catalog', () => {
    const bundled = tokenCost('codex', 'gpt-6.2-sol', '2026-11-24T00:00:00Z', counts)!.usd;
    installCatalogPrices({ 'gpt-6.2-sol': [{ from: null, rates }] });
    expect(tokenCost('codex', 'gpt-6.2-sol', '2026-11-24T00:00:00Z', counts)!.usd).toBe(bundled);
  });
});

describe('cheapestModel', () => {
  it('picks the lowest input price and skips unpriced models', () => {
    expect(cheapestModel(['claude-opus-5-5', 'claude-haiku-5-5', 'claude-unknown'])).toBe('claude-haiku-5-5');
    expect(cheapestModel(['gpt-6-sol', 'gpt-6-luna-20260101'])).toBe('gpt-6-luna-20260101');
    expect(cheapestModel(['made-up'])).toBeNull();
  });
});

const AT = '2026-10-26T12:00:00Z';
const t = (inputTokens: number, outputTokens: number, cachedTokens = 0, cacheWriteTokens = 0) => ({ inputTokens, outputTokens, cachedTokens, cacheWriteTokens });

describe('tokenCost', () => {
  it('selects rates before and on their effective UTC date', () => {
    const old = { from: null, rates: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWriteLong: 8 } };
    const current = { from: '2026-10-26', rates: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, cacheWriteLong: 4 } };
    const history = [old, current];
    expect(priceAt(history, '2026-10-25T23:59:59Z')).toBe(old);
    expect(priceAt(history, Date.parse('2026-10-26T00:00:00Z'))).toBe(current);
    expect(priceAt(history, Date.parse('2026-10-26T00:00:00Z') - 1)).toBe(old);
    expect(priceAt(history, '2026-10-26T01:00:00+02:00')).toBe(old);
    expect(priceAt(history, '2026-10-25T23:00:00-02:00')).toBe(current);
    expect(priceAt(history, 'not a time')).toBeNull();
  });
  it('prices Sonnet 5.5 cache reads at $0.20 before 2026-10-07 and $0.10 from then', () => {
    const reads = t(0, 0, 1_000_000);
    expect(tokenCost('claude', 'claude-sonnet-5-5', '2026-10-06T23:59:59Z', reads)!.usd).toBeCloseTo(0.2);
    expect(tokenCost('claude', 'claude-sonnet-5-5', '2026-10-07T00:00:00Z', reads)!.usd).toBeCloseTo(0.1);
  });
  it('bills Claude cache reads and writes apart from input', () => {
    // Opus 5.5: $4 in, $20 out, $0.20 read, $5 write per MTok.
    const cost = tokenCost('claude', 'claude-opus-5-5', AT, t(1_000_000, 1_000_000, 1_000_000, 1_000_000))!;
    expect(cost.usd).toBeCloseTo(4 + 20 + 0.2 + 5);
    expect(cost.uncachedUsd).toBeCloseTo(3 * 4 + 20);
  });
  it('treats OpenAI cached tokens as part of input', () => {
    // gpt-6.1-sol: $2 in, $0.10 cached, $10 out.
    const cost = tokenCost('codex', 'gpt-6.1-sol', AT, t(100_000, 0, 40_000))!;
    expect(cost.usd).toBeCloseTo(0.06 * 2 + 0.04 * 0.1);
    expect(promptTokens('codex', t(100_000, 0, 40_000))).toBe(100_000);
  });
  it('prices OpenAI prompts over 272K at the long-context rates', () => {
    expect(tokenCost('codex', 'gpt-6.1-sol', AT, t(1_000_000, 0))!.usd).toBeCloseTo(4);
  });
  it('prices a long Haiku 5.5 prompt at the higher rates, cache reads included', () => {
    const short = tokenCost('claude', 'claude-haiku-5-5', AT, t(1_000, 1_000_000, 99_000))!;
    const long = tokenCost('claude', 'claude-haiku-5-5', AT, t(1_000, 1_000_000, 100_000))!;
    expect(short.usd).toBeCloseTo(0.001 * 0.1 + 0.5 + 0.099 * 0.01);
    expect(long.usd).toBeCloseTo(0.001 * 0.5 + 2.5 + 0.1 * 0.05);
  });
  it('skips the long step for summed totals', () => {
    expect(tokenCost('claude', 'claude-haiku-5-5', AT, t(1_000_000, 0), false)!.usd).toBeCloseTo(0.1);
  });
  it('prices Fable 5.2 and Mythos 5.2', () => {
    // $8 in, $40 out, $0.20 read, $10 write per MTok.
    for (const model of ['claude-fable-5-2', 'claude-mythos-5-2']) {
      expect(tokenCost('claude', model, AT, t(1_000_000, 1_000_000, 1_000_000, 1_000_000))!.usd).toBeCloseTo(8 + 40 + 0.2 + 10);
    }
  });
  it('matches dated snapshots and returns null for unknown models', () => {
    expect(tokenCost('claude', 'claude-opus-5-5-20260901', AT, t(1_000_000, 0))!.usd).toBeCloseTo(4);
    expect(tokenCost('codex', 'gpt-image-2', AT, t(10, 10))).toBeNull();
  });
  it('prices Gemini models used by Antigravity, including >200K long-context tiers and dated Argon rates', () => {
    // gemini-4-neon: $3 in, $0.15 cached, $15 out (cached tokens included in prompt input).
    expect(tokenCost('antigravity', 'gemini-4-neon', AT, t(1_000_000, 100_000, 800_000))!.usd)
      .toBeCloseTo(0.2 * 3 + 0.8 * 0.15 + 0.1 * 15);
    // gemini-4-argon: introductory rate then standard rate.
    expect(tokenCost('antigravity', 'gemini-4-argon', '2026-11-30T23:59:59Z', t(1_000_000, 100_000, 500_000))!.usd)
      .toBeCloseTo(0.5 * 2 + 0.5 * 0.1 + 0.1 * 10);
    expect(tokenCost('antigravity', 'gemini-4-argon', '2026-12-01T00:00:00Z', t(1_000_000, 100_000, 500_000))!.usd)
      .toBeCloseTo(0.5 * 4 + 0.5 * 0.2 + 0.1 * 20);
    // gemini-3.1-pro: $2/$0.20/$12 up to 200K, $4/$0.40/$18 above 200K.
    expect(tokenCost('antigravity', 'gemini-3.1-pro', AT, t(200_000, 100_000, 100_000))!.usd)
      .toBeCloseTo(0.1 * 2 + 0.1 * 0.2 + 0.1 * 12);
    expect(tokenCost('antigravity', 'gemini-3.1-pro', AT, t(300_000, 100_000, 100_000))!.usd)
      .toBeCloseTo(0.2 * 4 + 0.1 * 0.4 + 0.1 * 18);
    expect(tokenCost('antigravity', 'gemini-3-flash', AT, t(1_000_000, 1_000_000, 500_000))!.usd)
      .toBeCloseTo(0.5 * 0.5 + 0.5 * 0.05 + 3);
    expect(tokenCost('antigravity', 'gemini-3.1-flash-lite', AT, t(1_000_000, 1_000_000, 0))!.usd)
      .toBeCloseTo(0.25 + 1.5);
  });
});


describe('uncachedInputTokens', () => {
  const tokens = t(100_000, 0, 60_000, 10_000);
  it.each(['claude', 'codex', 'openai', 'antigravity', 'gemini'])('with cache reads and billed writes, makes up %s prompt tokens', (provider) => {
    const writes = reportsCacheWrites(provider) ? tokens.cacheWriteTokens : 0;
    expect(uncachedInputTokens(provider, tokens) + tokens.cachedTokens + writes).toBe(promptTokens(provider, tokens));
  });
  it('is Claude input as reported, and the remainder of OpenAI and Gemini input', () => {
    expect(uncachedInputTokens('claude', tokens)).toBe(100_000);
    expect(uncachedInputTokens('codex', tokens)).toBe(30_000);
    expect(uncachedInputTokens('antigravity', tokens)).toBe(40_000);
    expect(uncachedInputTokens('codex', t(10, 0, 20, 5))).toBe(0);
  });
  it.each(['claude', 'codex'])('is what %s pricing bills at the input rate', (provider) => {
    // One uncached token costs the input rate.
    const model = provider === 'claude' ? 'claude-opus-5-5' : 'gpt-6.1-sol';
    const b = tokenCostBreakdown(provider, model, AT, tokens)!;
    const perToken = tokenCostBreakdown(provider, model, AT, t(1, 0))!.uncachedInputUsd;
    expect(b.uncachedInputUsd).toBeCloseTo(uncachedInputTokens(provider, tokens) * perToken);
  });
});

describe('observed billing metadata', () => {
  it('splits Claude 5-minute and 1-hour writes and bounds invalid subsets', () => {
    const tokens = { ...t(0, 0, 0, 1_000_000), cacheWrite1hTokens: 400_000 };
    expect(tokenCost('claude', 'claude-opus-5-5', AT, tokens)!.usd).toBeCloseTo(0.6 * 5 + 0.4 * 8);
    expect(tokenCost('claude', 'claude-opus-5-5', AT, { ...tokens, cacheWrite1hTokens: 2_000_000 })!.usd).toBeCloseTo(8);
    expect(tokenCost('claude', 'claude-opus-5-5', AT, { ...tokens, cacheWrite1hTokens: -1 })!.usd).toBeCloseTo(5);
  });
  it.each(['codex', 'openai'])('prices %s writes included in input, with and without a 12-hour subset', (provider) => {
    const tokens = { ...t(100_000, 0, 20_000, 40_000), cacheWriteLongTokens: null };
    expect(reportsCacheWrites(provider)).toBe(true);
    expect(promptTokens(provider, tokens)).toBe(100_000);
    expect(tokenCost(provider, 'gpt-6.1-sol', AT, tokens)!.usd).toBeCloseTo(0.04 * 2 + 0.02 * 0.1 + 0.04 * 2.5);
    expect(tokenCost(provider, 'gpt-6.1-sol', AT, { ...tokens, cacheWriteLongTokens: 10_000 })!.usd)
      .toBeCloseTo(0.04 * 2 + 0.02 * 0.1 + 0.03 * 2.5 + 0.01 * 5);
  });
  it.each(['codex', 'openai'])('prices legacy %s writes at the 30-minute rate when new fields are absent', (provider) => {
    expect(tokenCost(provider, 'gpt-6.1-sol', AT, t(100_000, 0, 20_000, 40_000))!.usd).toBeCloseTo(0.04 * 2 + 0.02 * 0.1 + 0.04 * 2.5);
  });
  it('uses Claude fast cache multipliers', () => {
    expect(tokenCost('claude', 'claude-fable-5-2', AT,
      { ...t(1_000_000, 1_000_000, 1_000_000, 1_000_000), cacheWrite1hTokens: 500_000, tier: 'fast' })!.usd)
      .toBeCloseTo(16 + 80 + 0.4 + 0.5 * 20 + 0.5 * 32);
  });
  it.each(['fast', 'flex'] as const)('selects %s rates, including long-context cache writes', (tier) => {
    const scale = tier === 'fast' ? 2 : 0.5;
    const tokens = { ...t(1_000_000, 1_000_000, 200_000, 400_000), cacheWriteLongTokens: 100_000, tier };
    expect(tokenCost('codex', 'gpt-6.1-sol', AT, tokens)!.usd).toBeCloseTo((0.4 * 4 + 15 + 0.2 * 0.2 + 0.3 * 5 + 0.1 * 10) * scale);
  });
  it('uses standard rates for absent, null, unknown and unsupported tiers', () => {
    const tokens = t(100_000, 0);
    const expected = tokenCost('codex', 'gpt-6.1-sol', AT, tokens);
    // Stored events are untyped JSON: inherited property names must not select a tier.
    for (const tier of [undefined, null, 'standard', 'other', 'priority', 'constructor', '__proto__']) {
      expect(tokenCost('codex', 'gpt-6.1-sol', AT, { ...tokens, tier } as Parameters<typeof tokenCost>[3])).toEqual(expected);
    }
    expect(tokenCost('claude', 'claude-sonnet-5-5', AT, { ...tokens, tier: 'flex' }))
      .toEqual(tokenCost('claude', 'claude-sonnet-5-5', AT, tokens));
    expect(tokenCost('codex', 'gpt-6-sol', AT, { ...tokens, tier: 'ultrafast' }))
      .toEqual(tokenCost('codex', 'gpt-6-sol', AT, tokens));
  });
  it('selects Ultrafast rates, including long-context cache writes', () => {
    const tokens = { ...t(1_000_000, 1_000_000, 200_000, 400_000), cacheWriteLongTokens: 100_000 };
    for (const model of ['gpt-6.1-sol', 'gpt-6-astra']) {
      expect(tokenCost('codex', model, AT, { ...tokens, tier: 'ultrafast' })!.usd).toBeCloseTo(tokenCost('codex', model, AT, tokens)!.usd * 6);
    }
    const short = { ...t(100_000, 100_000), tier: 'ultrafast' as const };
    expect(tokenCost('codex', 'gpt-6.2-sol', '2027-03-01T07:59:59Z', short)!.usd).toBeCloseTo(0.1 * (6 + 30));
    expect(tokenCost('codex', 'gpt-6.2-sol', '2027-03-01T08:00:00Z', short)!.usd).toBeCloseTo(0.1 * (12 + 60));
  });
  it('reads a reported billing tier, rejecting unknown values', () => {
    expect(['standard', 'fast', 'flex', 'ultrafast', 'priority', 'constructor', 'FAST', 7, null, undefined].map(billingTier))
      .toEqual(['standard', 'fast', 'flex', 'ultrafast', null, null, null, null, null, null]);
  });
});

describe('dated changes from the pricing pages', () => {
  const million = { ...t(1_000_000, 0), tier: 'fast' as const };
  it('prices GPT-5.6 Sol at the promotion until the price check saw it end on 2026-12-04, at every tier', () => {
    const short = t(100_000, 100_000);
    expect(tokenCost('codex', 'gpt-5.6-sol', '2026-12-03T23:59:59Z', short)!.usd).toBeCloseTo(0.1 * (4 + 20));
    expect(tokenCost('codex', 'gpt-5.6-sol', '2026-12-04T00:00:00Z', short)!.usd).toBeCloseTo(0.1 * (5 + 30));
    expect(tokenCost('codex', 'gpt-5.6-sol', '2026-12-04T00:00:00Z', { ...short, tier: 'fast' })!.usd).toBeCloseTo(0.1 * (10 + 60));
    expect(tokenCost('codex', 'gpt-5.6-sol', '2026-12-04T00:00:00Z', { ...short, tier: 'flex' })!.usd).toBeCloseTo(0.1 * (2.5 + 15));
    expect(tokenCost('codex', 'gpt-5.6-sol', '2026-12-04T00:00:00Z', t(1_000_000, 0))!.usd).toBeCloseTo(10);
  });
  it('prices Opus 4.8 fast requests at fast rates until Anthropic removed fast mode on 2026-11-30', () => {
    expect(tokenCost('claude', 'claude-opus-4-8', '2026-11-29T23:59:59Z', million)!.usd).toBeCloseTo(10);
    expect(tokenCost('claude', 'claude-opus-4-8', '2026-11-30T00:00:00Z', million)!.usd).toBeCloseTo(5);
  });
  it('lists GPT-6.2 Ultrafast at 3x Standard until midnight Pacific on 2027-03-01, then 6x', () => {
    for (const id of ['gpt-6.2-sol', 'gpt-6.2-astra']) {
      const before = listedPrices(Date.parse('2027-03-01T07:59:59Z')).get(id)!;
      expect(before.tiers!.ultrafast!.rates.input).toBeCloseTo(before.rates.input * 3);
      expect(before.tiers!.ultrafast!.long!.output).toBeCloseTo(before.long!.output * 3);
      expect(before.next!.tiers!.ultrafast!.rates.input).toBeCloseTo(before.rates.input * 6);
      const after = listedPrices(Date.parse('2027-03-01T08:00:00Z')).get(id)!;
      expect(after.tiers!.ultrafast).toEqual(before.next!.tiers!.ultrafast);
      expect(after.next).toBeUndefined();
    }
  });
  it('lists Ultrafast at 6x Standard for GPT-6 Astra and GPT-6.1 Sol', () => {
    for (const id of ['gpt-6-astra', 'gpt-6.1-sol']) {
      const price = listedPrices(Date.parse('2026-12-08T00:00:00Z')).get(id)!;
      expect(price.tiers!.ultrafast!.rates.cacheWriteLong).toBeCloseTo(price.rates.cacheWriteLong * 6);
      expect(price.tiers!.ultrafast!.long!.cacheRead).toBeCloseTo(price.long!.cacheRead * 6);
    }
  });
  it('prices GPT-6.3 Astra at Standard and Fast, long context included, with Ultrafast at Standard', () => {
    const short = t(100_000, 100_000);
    expect(tokenCost('codex', 'gpt-6.3-astra', AT, short)!.usd).toBeCloseTo(0.1 * (8 + 40));
    expect(tokenCost('codex', 'gpt-6.3-astra', AT, { ...short, tier: 'fast' })!.usd).toBeCloseTo(0.1 * (16 + 80));
    expect(tokenCost('codex', 'gpt-6.3-astra', AT, t(1_000_000, 0))!.usd).toBeCloseTo(16);
    expect(tokenCost('codex', 'gpt-6.3-astra', AT, { ...short, tier: 'ultrafast' })).toEqual(tokenCost('codex', 'gpt-6.3-astra', AT, short));
  });
});
