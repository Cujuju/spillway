import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkSource, compare, fetchPage, money, parseAnthropic, parseOpenAI } from './checkPrices.mts';

const ANTHROPIC = `
## Model pricing

| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |
| :-- | :-- | :-- | :-- | :-- | :-- |
| Claude Sonnet 5.5 | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.10 / MTok<sup>2</sup> | $10 / MTok |
| Claude Opus 4 ([retired, except on X](https://example.com)) | $15 / MTok | $18.75 / MTok | $30 / MTok | $1.50 / MTok | $75 / MTok |
| Claude Haiku 5.5 (for prompts up to 100,000 tokens) | $0.10 / MTok | $0.125 / MTok | $0.20 / MTok | $0.01 / MTok | $0.50 / MTok |
| Claude Haiku 5.5 (for prompts over 100,000 tokens) | $0.50 / MTok | $0.625 / MTok | $1 / MTok | $0.05 / MTok | $2.50 / MTok |

### Fast mode pricing

| Model | Input | Output |
| --- | --- | --- |
| Claude Sonnet 5.5 | $4 | $20 |

## Cloud platform pricing

| Model | Base input tokens | Output tokens |
| :-- | :-- | :-- |
| Claude Elsewhere 1 | $99 / MTok | $99 / MTok |
`;

const OPENAI = `
### Standard pricing data

| Model | Short context input | Short context output | Short context cached input | Short context 30m write | Short context 12h write | Long context input | Long context output | Long context cached input | Long context 30m write | Long context 12h write |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gpt-6.1-sol | $2.00 | $10.00 | $0.10 | $2.50 | $5.00 | $4.00 | $15.00 | $0.20 | $5.00 | $10.00 |
| gpt-6.2-sol | $2.00 | $10.00 | $0.10 | $2.50 | $5.00 | $4.00 | $15.00 | $0.20 | $5.00 | $10.00 |
| gpt-5.5 (<272K context length) | $5.00 | $30.00 | $0.50 | - | - | $10.00 | $45.00 | $1.00 | - | - |

| Model | Input | Output | Cached input |
| --- | --- | --- | --- |
| gpt-5.2-pro | $21.00 | $168.00 | - |

### Batch pricing data

| Model | Input | Output | Cached input |
| --- | --- | --- | --- |
| gpt-6.1-sol | $1.00 | $5.00 | $0.05 |

### Flex pricing data

| Model | Input | Output | Cached input |
| --- | --- | --- | --- |
| gpt-6.1-sol | $1.00 | $5.00 | $0.05 |

### Fast pricing data

| Model | Input | Output | Cached input |
| --- | --- | --- | --- |
| gpt-6.1-sol | $4.00 | $20.00 | $0.20 |

### Ultrafast pricing data

| Model | Input | Output | Cached input |
| --- | --- | --- | --- |
| gpt-6.1-sol | $12.00 | $60.00 | $0.60 |

For GPT-6.2 Sol, Ultrafast costs 3 times the Standard rate through February 28, 2027, and 6 times the Standard rate starting March 1, 2027 (Pacific time).

### Ultrafast promotion pricing data

| Model | Input | Output | Cached input |
| --- | --- | --- | --- |
| gpt-6.2-sol | $6.00 | $30.00 | $0.30 |

### Ultrafast list pricing data

| Model | Input | Output | Cached input |
| --- | --- | --- | --- |
| gpt-6.2-sol | $12.00 | $60.00 | $0.60 |
`;

afterEach(() => { vi.restoreAllMocks(); });

const r = (input: number, cacheWrite: number, cacheRead: number, output: number) => ({ input, cacheWrite, cacheWriteLong: input * 2, cacheRead, output });
const claude = { name: 'Anthropic', url: 'https://a/pricing.md', provider: 'claude', owns: (id: string) => id.startsWith('claude-') };
const openai = { name: 'OpenAI', url: 'https://o/pricing.md', provider: 'codex', owns: (id: string) => !id.startsWith('claude-') };

describe('money', () => {
  it('reads dollars, footnotes and dashes, and rejects anything else', () => {
    expect(money('$0.20 / MTok<sup>1</sup>')).toBe(0.2);
    expect(money('$1,000.50')).toBe(1000.5);
    expect(money('-')).toBeNull();
    expect(() => money('Contact sales')).toThrow('unreadable price');
  });
});

describe('parsers', () => {
  it('reads the Anthropic model table only, with Haiku long-context rows', () => {
    const page = parseAnthropic(ANTHROPIC);
    expect([...page.keys()]).toEqual(['claude-sonnet-5-5', 'claude-opus-4', 'claude-haiku-5-5']);
    expect(page.get('claude-sonnet-5-5')!.rates).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, cacheWriteLong: 4 });
    expect(page.get('claude-haiku-5-5')).toEqual({ rates: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, cacheWriteLong: 0.2 }, long: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625, cacheWriteLong: 1 } });
  });
  it('reads OpenAI standard tables only, in both layouts', () => {
    const page = parseOpenAI(OPENAI);
    expect(page.get('gpt-6.1-sol')!.rates).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, cacheWriteLong: 5 });
    expect(page.get('gpt-6.1-sol')!.long!.input).toBe(4);
    expect(page.get('gpt-5.5')!.rates.cacheWrite).toBeNull();
    expect(page.get('gpt-5.2-pro')!.rates).toEqual({ input: 21, output: 168, cacheRead: null, cacheWrite: null, cacheWriteLong: null });
  });
  it('fails loudly when a section is missing', () => {
    expect(() => parseAnthropic('# nothing')).toThrow('heading not found');
    expect(() => parseOpenAI('# nothing')).toThrow('heading not found');
  });
});

describe('fetchPage', () => {
  const md = (body: string, status = 200, type = 'text/markdown; charset=utf-8') => new Response(body, { status, headers: { 'content-type': type } });
  const replies = (...rs: (Response | Error)[]) => {
    const get = vi.fn<typeof fetch>();
    for (const r of rs) r instanceof Error ? get.mockRejectedValueOnce(r) : get.mockResolvedValueOnce(r);
    return get;
  };
  const NO_WAIT = [0, 0];
  it('retries network errors and transient statuses, then returns the markdown', async () => {
    const get = replies(new Error('ECONNRESET'), md('', 503), md('# ok'));
    expect(await fetchPage('https://x/p.md', get, NO_WAIT)).toBe('# ok');
    expect(get).toHaveBeenCalledTimes(3);
  });
  it('returns null, without throwing, when the page stays unreachable or serves HTML', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await fetchPage('https://x/p.md', replies(md('', 429), md('', 403), md('', 500)), NO_WAIT)).toBeNull();
    expect(await fetchPage('https://x/p.md', replies(...[1, 2, 3].map(() => md('<html>', 200, 'text/html'))), NO_WAIT)).toBeNull();
  });
  it('fails at once when the page is gone', async () => {
    const get = replies(md('', 404));
    await expect(fetchPage('https://x/p.md', get, NO_WAIT)).rejects.toThrow('HTTP 404');
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('compare', () => {
  it('reports changed and new models, not ones dropped from the page', () => {
    const ours = new Map([
      ['claude-sonnet-5-5', { rates: r(2, 2.5, 0.2, 10), tiers: { fast: { rates: r(4, 5, 0.2, 20) } } }],
      ['claude-haiku-5-5', { rates: r(0.1, 0.125, 0.01, 0.5), long: r(0.5, 0.625, 0.05, 2.5) }],
      ['claude-gone', { rates: r(1, 1, 1, 1) }],
    ]);
    expect(compare(claude, parseAnthropic(ANTHROPIC), ours)).toEqual([
      '### Anthropic ([page](https://a/pricing))',
      '- **Changed:** `claude-sonnet-5-5` cacheRead: $0.2 → $0.1',
      '- **New:** `claude-opus-4` input $15, output $75, cache read $1.5',
    ]);
  });
  it('compares OpenAI write lifetimes and tier tables', () => {
    const page = new Map([...parseOpenAI(OPENAI)].filter(([id]) => id === 'gpt-6.1-sol'));
    const rates = { ...r(2, 2.5, 0.1, 10), cacheWriteLong: 5 };
    const tiers = { fast: { rates: r(4, 4, 0.2, 20) }, flex: { rates: r(1, 1, 0.05, 5) }, ultrafast: { rates: r(12, 12, 0.6, 60) } };
    const ours = new Map([['gpt-6.1-sol', { rates, long: { ...r(4, 5, 0.2, 15), cacheWriteLong: 10 }, tiers }]]);
    expect(compare(openai, page, ours)).toEqual([]);
    ours.get('gpt-6.1-sol')!.rates.cacheWriteLong = 2;
    tiers.fast.rates.input = 3;
    expect(compare(openai, page, ours).join('\n')).toContain('cacheWriteLong: $2 → $5');
    expect(compare(openai, page, ours).join('\n')).toContain('fast input: $3 → $4');
  });
  it('fails when no tracked model is on the page', () => {
    expect(() => compare(openai, new Map(), new Map([['gpt-6.1-sol', { rates: r(2, 2, 0.1, 10) }]]))).toThrow('no tracked model');
  });
});

describe('checkSource', () => {
  it('turns an unreadable page layout into a report line for the issue', () => {
    const checked = checkSource({ ...openai, parse: parseOpenAI }, OPENAI.replace('### Flex pricing data', '#### Flex'), new Map());
    expect(checked.failed).toBe(true);
    expect(checked.lines).toEqual([
      '### OpenAI ([page](https://o/pricing))',
      '- **Check failed:** heading not found: ### Flex pricing data. Fix `scripts/checkPrices.mts` for the page\'s layout.',
    ]);
  });
});


it('compares Claude 1-hour writes and fast cache multipliers', () => {
  const page = parseAnthropic(ANTHROPIC);
  const mine = { rates: r(2, 2.5, 0.1, 10), tiers: { fast: { rates: r(4, 5, 0.2, 20) } } };
  expect(page.get('claude-sonnet-5-5')!.tiers!.fast!.rates).toEqual(mine.tiers.fast.rates);
  mine.rates.cacheWriteLong = 3;
  mine.tiers.fast.rates.cacheWriteLong = 6;
  const report = compare(claude, page, new Map([['claude-sonnet-5-5', mine]])).join('\n');
  expect(report).toContain('cacheWriteLong: $3 → $4');
  expect(report).toContain('fast cacheWriteLong: $6 → $8');
});

it('reads and compares both OpenAI tier lifetime columns and long-context rates', () => {
  const table = OPENAI.split('### Standard pricing data')[1]!.split('| Model | Input')[0]!;
  const page = parseOpenAI(OPENAI.replace(/### Flex pricing data[\s\S]*(?=### Ultrafast pricing data)/, `### Flex pricing data\n${table}\n### Fast pricing data\n${table}\n`));
  const listed = page.get('gpt-6.1-sol')!;
  expect(listed.tiers!.flex!.rates.cacheWriteLong).toBe(5);
  expect(listed.tiers!.fast!.long!.cacheWrite).toBe(5);
  expect(listed.tiers!.fast!.long!.cacheWriteLong).toBe(10);
  const standard = { ...r(2, 2.5, 0.1, 10), cacheWriteLong: 5 };
  const long = { ...r(4, 5, 0.2, 15), cacheWriteLong: 10 };
  const ours = { rates: standard, long, tiers: { fast: { rates: standard, long: { ...long, cacheWriteLong: 9 } } } };
  const report = compare(openai, new Map([['gpt-6.1-sol', listed]]), new Map([['gpt-6.1-sol', ours]])).join('\n');
  expect(report).toContain('fast long-context cacheWriteLong: $9 → $10');
  expect(report).toContain('flex rates listed but not tracked');
});

describe('OpenAI Ultrafast', () => {
  const standard = { ...r(2, 2.5, 0.1, 10), cacheWriteLong: 5 };
  const x = (rates: typeof standard, k: number) => Object.fromEntries(Object.entries(rates).map(([f, v]) => [f, v * k])) as typeof standard;
  /** Promotion in effect; list rates from midnight Pacific on the page's start day. */
  const long = { ...r(4, 5, 0.2, 15), cacheWriteLong: 10 };
  const ours = () => new Map([['gpt-6.2-sol', { rates: standard, long, tiers: { ultrafast: { rates: x(standard, 3) } },
    next: { from: '2027-03-01T08:00:00Z', rates: standard, tiers: { ultrafast: { rates: x(standard, 6) } } } }]]);
  const page = () => new Map([...parseOpenAI(OPENAI)].filter(([id]) => id === 'gpt-6.2-sol'));

  it('reads the Ultrafast table, the promotion in effect, and the list rates with their Pacific start day', () => {
    const parsed = parseOpenAI(OPENAI);
    expect(parsed.get('gpt-6.1-sol')!.tiers!.ultrafast!.rates).toEqual({ input: 12, output: 60, cacheRead: 0.6, cacheWrite: null, cacheWriteLong: null });
    expect(parsed.get('gpt-6.2-sol')!.tiers!.ultrafast!.rates.input).toBe(6);
    expect(parsed.get('gpt-6.2-sol')!.next).toEqual({ from: '2027-03-01', tiers: { ultrafast: { rates: { input: 12, output: 60, cacheRead: 0.6, cacheWrite: null, cacheWriteLong: null } } } });
    expect(parsed.get('gpt-6.1-sol')!.next).toBeUndefined();
  });
  it('matches a table that holds the promotion and the dated list rates', () => {
    expect(compare(openai, page(), ours())).toEqual([]);
  });
  it('reports drift in the promotion, the list rates, and the day they start', () => {
    const mine = ours().get('gpt-6.2-sol')!;
    mine.tiers.ultrafast.rates.input = 5;
    mine.next.tiers.ultrafast.rates.output = 50;
    mine.next.from = '2027-04-01T07:00:00Z';
    const report = compare(openai, page(), new Map([['gpt-6.2-sol', mine]])).join('\n');
    expect(report).toContain('ultrafast input: $5 → $6');
    expect(report).toContain('scheduled ultrafast output: $50 → $60');
    expect(report).toContain('scheduled rates start 2027-04-01 → 2027-03-01 (Pacific)');
  });
  it('reports a scheduled start that is not midnight Pacific, such as a UTC date', () => {
    const mine = ours().get('gpt-6.2-sol')!;
    mine.next.from = '2027-03-01';
    expect(compare(openai, page(), new Map([['gpt-6.2-sol', mine]])).join('\n')).toContain('scheduled rates start 2027-03-01, not midnight Pacific');
  });
  it('reports scheduled rates the table lacks, and ones the page dropped', () => {
    const { next: _, ...current } = ours().get('gpt-6.2-sol')!;
    expect(compare(openai, page(), new Map([['gpt-6.2-sol', current]])).join('\n')).toContain('scheduled rates from 2027-03-01 listed but not tracked');
    const withoutPromo = OPENAI.replace(/### Ultrafast promotion pricing data[\s\S]*$/, '');
    const dropped = new Map([...parseOpenAI(withoutPromo)].filter(([id]) => id === 'gpt-6.2-sol'));
    expect(compare(openai, dropped, ours()).join('\n')).toContain('scheduled rates from 2027-03-01 tracked but not listed');
  });
  it('fails loudly when the promotion has no readable Pacific start day or list table', () => {
    expect(() => parseOpenAI(OPENAI.replace('(Pacific time)', '(UTC)'))).toThrow('Ultrafast list start day not found');
    expect(() => parseOpenAI(OPENAI.replace('### Ultrafast list pricing data', '#### List'))).toThrow('heading not found: ### Ultrafast list pricing data');
    expect(() => parseOpenAI(OPENAI.replace('### Ultrafast pricing data', '#### Ultrafast'))).toThrow('heading not found: ### Ultrafast pricing data');
  });
});
