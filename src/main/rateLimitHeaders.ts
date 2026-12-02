// These bounds match the proxy's desktop API contract.
const MAX_HEADERS = 64;
const MAX_NAME_BYTES = 128;
const MAX_VALUE_BYTES = 512;
const ANTHROPIC_RATE_LIMIT = 'anthropic-ratelimit-';

function isRateLimitHeader(name: string): boolean {
  if (name.length > MAX_NAME_BYTES || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name) || name.endsWith('-')) return false;
  if (name === 'retry-after' || name.startsWith('x-ratelimit-')) return true;
  if (!name.startsWith(ANTHROPIC_RATE_LIMIT)) return false;
  const field = name.slice(ANTHROPIC_RATE_LIMIT.length);
  return field === 'unified-fallback' || field === 'unified-fallback-percentage'
    || field.startsWith('requests-') || field.startsWith('tokens-') || field.includes('-tokens-');
}

/** Validate an attached proxy's metadata before retaining its values verbatim. */
export function parseRateLimitHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw).filter(([name, value]) =>
    isRateLimitHeader(name) && typeof value === 'string' && Buffer.byteLength(value) <= MAX_VALUE_BYTES
    && value.trim() !== '' && !/\p{Cc}/u.test(value)).slice(0, MAX_HEADERS);
  return entries.length ? Object.fromEntries(entries) : undefined;
}
