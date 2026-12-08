import { describe, expect, it } from 'vitest';
import { usd } from '../lib/format';
import { emptyCounts } from '@shared/activityCounts';
import { compactNumber } from '../lib/format';
import { summarize, UNCACHED_INPUT_LABEL } from '../lib/activityStats';
import { costText, countRows } from './activityFormat';

const PRICED_USD = 1.5;

describe('costText', () => {
  it('shows the cost when any request had a price', () => {
    expect(costText({ costUsd: PRICED_USD, requests: 3, unpricedRequests: 1 })).toBe(usd(PRICED_USD));
  });
  it('shows a dash when every request was unpriced', () => {
    expect(costText({ costUsd: 0, requests: 2, unpricedRequests: 2 })).toBe('—');
  });
  it('shows zero cost when there were no requests', () => {
    expect(costText({ costUsd: 0, requests: 0, unpricedRequests: 0 })).toBe(usd(0));
  });
});

describe('countRows', () => {
  it('reads uncached input, not each provider\'s raw input (#420)', () => {
    const base = { ...emptyCounts(), requests: 1 };
    const s = summarize([
      { ...base, provider: 'claude', inputTokens: 9_000, cachedTokens: 700_000_000 },
      { ...base, provider: 'codex', inputTokens: 900_000_000, cachedTokens: 850_000_000 },
    ]);
    const input = countRows(s).find((r) => r.label === UNCACHED_INPUT_LABEL);
    expect(input?.value).toBe(compactNumber(9_000 + 50_000_000));
    expect(countRows(s).some((r) => r.label === 'Input')).toBe(false);
  });
});
