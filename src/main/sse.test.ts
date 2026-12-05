import { describe, expect, it } from 'vitest';
import { parseActivityEvent, SseParser } from './sse';

describe('SseParser', () => {
  it('joins messages split across chunks and skips comments', () => {
    const p = new SseParser();
    expect(p.push('event: ready\ndata: {}\n\n: keep-alive\n\nevent: req')).toEqual([{ event: 'ready', data: '{}' }]);
    expect(p.push('uest\r\ndata: {"a":1}\r\n\r\n')).toEqual([{ event: 'request', data: '{"a":1}' }]);
  });

  it('joins multi-line data', () => {
    expect(new SseParser().push('data: a\ndata: b\n\n')).toEqual([{ event: 'message', data: 'a\nb' }]);
  });

  it('parses SSE id lines and ignores ids containing NUL', () => {
    const p = new SseParser();
    expect(p.push('id: boot1-0\nevent: ready\ndata: {}\n\nid: boot1-1\nevent: request\ndata: {"request_id":"r1"}\n\n')).toEqual([
      { id: 'boot1-0', event: 'ready', data: '{}' },
      { id: 'boot1-1', event: 'request', data: '{"request_id":"r1"}' },
    ]);
    expect(p.push('id: bad\0id\nevent: request\ndata: {}\n\n')).toEqual([
      { event: 'request', data: '{}' },
    ]);
  });
});

describe('parseActivityEvent', () => {
  it('reads present output timing and omits it on legacy events', () => {
    const parse = (output_timing?: unknown) => parseActivityEvent(JSON.stringify({ request_id: 'r', output_timing }));
    expect(parse({ version: 1, status: 'measured', interval_token_basis: 'cumulative_usage_delta',
      first_output_ms: 15, last_output_ms: 25, interval_tokens: 4 })?.outputTiming)
      .toMatchObject({ status: 'measured', sampleTokens: 4, sampleMs: 10 });
    expect(parse({ version: 2 })?.outputTiming).toMatchObject({ status: 'unrecognized', sampleTokens: null, sampleMs: null });
    expect(parse()).not.toHaveProperty('outputTiming');
  });

  it('passes reasoning usage into output timing with negative offsets', () => {
    const event = parseActivityEvent(JSON.stringify({ request_id: 'r', reasoning_tokens: 200,
      output_timing: { version: 1, status: 'measured', first_output_ms: -25, last_output_ms: -15,
        output_events: 10, generated_tokens: 300, hidden_reasoning: 'present', interval_token_basis: 'unavailable',
        interval_tokens_reason: 'first_output_usage_unreported' } }));
    expect(event).toMatchObject({ thinkingTokens: 200, outputTiming: { firstOutputMs: -25, lastOutputMs: -15,
      hiddenReasoningTokens: 200, sampleTokens: 90, sampleTokenBasis: 'apportioned', sampleMs: 10 } });
  });

  it('reads raw rate-limit values and tolerates missing or malformed headers', () => {
    const parse = (headers?: unknown) => parseActivityEvent(JSON.stringify({ request_id: 'r', rate_limit_headers: headers }));
    expect(parse({ 'retry-after': '020', 'x-ratelimit-empty': '', 'x-ratelimit-invalid': 1, 'x-ratelimit-control': 'x\ny' })?.rateLimitHeaders)
      .toEqual({ 'retry-after': '020' });
    for (const headers of [undefined, null, [], '10', {}]) {
      expect(parse(headers)).toMatchObject({ requestId: 'r' });
      expect(parse(headers)).not.toHaveProperty('rateLimitHeaders');
    }
  });

  it('bounds retained rate-limit headers and excludes unrelated response metadata', () => {
    const limits = Object.fromEntries(Array.from({ length: 64 }, (_, n) => [`x-ratelimit-limit-${n}`, '1']));
    const event = parseActivityEvent(JSON.stringify({ request_id: 'r', rate_limit_headers: {
      'set-cookie': 'private', 'anthropic-ratelimit-unified-5h-utilization': '0.3',
      [`x-ratelimit-${'a'.repeat(117)}`]: '1', 'x-ratelimit-reset-tokens': 'é'.repeat(257),
      ...limits, 'x-ratelimit-extra': '1',
    } }));
    expect(event?.rateLimitHeaders).toEqual(limits);
  });

  it('preserves observed transport metadata without inferring historical transports', () => {
    expect(parseActivityEvent(JSON.stringify({ request_id: 'old', stream: true, executor_type: 'CodexWebsocketsExecutor' })))
      .toMatchObject({ downstreamTransport: null, upstreamTransport: null, transportFallbackReason: null });
    expect(parseActivityEvent(JSON.stringify({ request_id: 'attempt', downstream_transport: 'http', upstream_transport: 'websocket+http', transport_fallback_reason: 'websocket_upgrade_426' })))
      .toMatchObject({ downstreamTransport: 'http', upstreamTransport: 'websocket+http', transportFallbackReason: 'websocket_upgrade_426' });
    expect(parseActivityEvent(JSON.stringify({ request_id: 'bad', downstream_transport: 'sse', upstream_transport: 1, transport_fallback_reason: 'raw error body' })))
      .toMatchObject({ downstreamTransport: null, upstreamTransport: null, transportFallbackReason: null });
  });
  it('preserves full inbound trace identity independently of execution ID', () => {
    expect(parseActivityEvent('{"request_id":"execution","trace_id":"inbound-full-id"}')).toMatchObject({ requestId: 'execution', traceId: 'inbound-full-id' });
    expect(parseActivityEvent('{"request_id":"historical"}')?.traceId).toBeNull();
  });
  it('maps the proxy fields and prefers the client alias for the model', () => {
    const e = parseActivityEvent(JSON.stringify({
      at: '2026-10-25T12:00:00Z', request_id: 'r1', selection_id: 's1', provider: 'Claude', model: 'claude-x', alias: 'fable',
      auth_index: 'a1', stream: true, failed: true, status_code: 529, error: 'overloaded', latency_ms: 50, input_tokens: 10,
      output_tokens: 0, cached_tokens: 0, cache_creation_tokens: 40,
    }));
    expect(e).toMatchObject({ requestId: 'r1', cacheWriteTokens: 40, provider: 'claude', model: 'fable', failed: true, statusCode: 529, ttftMs: null, sessionId: null });
  });

  it('keeps the conversation the proxy keyed the request by', () => {
    expect(parseActivityEvent(JSON.stringify({ request_id: 'r1', session_id: 'claude:abc' }))).toMatchObject({ sessionId: 'claude:abc', movedFrom: null });
  });

  it('keeps effective model and effort separate from the requested alias and unknown metadata', () => {
    expect(parseActivityEvent(JSON.stringify({ request_id: 'r', alias: 'coding', model: 'gpt-5', reasoning_effort: '8192', parent_session_id: 'codex:parent' })))
      .toMatchObject({ model: 'coding', effectiveModel: 'gpt-5', reasoningEffort: '8192', parentSessionId: 'codex:parent', latencyMs: null });
    expect(parseActivityEvent(JSON.stringify({ request_id: 'old', model: 'gpt-5' })))
      .toMatchObject({ reasoningEffort: null, parentSessionId: null, latencyMs: null });
  });

  it('keeps the client that sent the request', () => {
    expect(parseActivityEvent(JSON.stringify({ request_id: 'r1', user_agent: 'codex_cli_rs/0.164.0' }))?.userAgent).toBe('codex_cli_rs/0.164.0');
    expect(parseActivityEvent(JSON.stringify({ request_id: 'r1' }))?.userAgent).toBeNull();
  });

  it('rejects malformed events', () => {
    expect(parseActivityEvent('not json')).toBeNull();
    expect(parseActivityEvent('{"provider":"claude"}')).toBeNull();
  });

  it("drops the app's own window-start requests", () => {
    expect(parseActivityEvent(JSON.stringify({ request_id: 'r2', provider: 'claude', purpose: 'window-start' }))).toBeNull();
  });
});


it('preserves the upstream response ID and tags live events as proxy usage', () => {
  expect(parseActivityEvent(JSON.stringify({ request_id: 'proxy_request', upstream_id: 'msg_response' })))
    .toMatchObject({ upstreamId: 'msg_response', source: 'proxy' });
  expect(parseActivityEvent(JSON.stringify({ request_id: 'older_proxy' }))?.upstreamId).toBeNull();
});

it('parses observed success status and only supported session kinds', () => {
  for (const kind of ['root', 'subagent', 'fork', 'compaction']) {
    expect(parseActivityEvent(JSON.stringify({ request_id: 'success', failed: false, status_code: 201, session_kind: kind })))
      .toMatchObject({ failed: false, statusCode: 201, sessionKind: kind });
  }
  for (const kind of [undefined, 'other', 1, ['root']]) expect(parseActivityEvent(JSON.stringify({ request_id: 'old', session_kind: kind }))?.sessionKind).toBeNull();
});


it('parses cache lifetime subsets and known billed tiers, preserving zero and unknown', () => {
  for (const tier of ['standard', 'fast', 'flex']) {
    expect(parseActivityEvent(JSON.stringify({ request_id: 'billing', cache_creation_tokens: 40,
      cache_creation_1h_tokens: 0, cache_creation_long_tokens: 20, tier })))
      .toMatchObject({ cacheWriteTokens: 40, cacheWrite1hTokens: 0, cacheWriteLongTokens: 20, tier });
  }
  expect(parseActivityEvent('{"request_id":"old"}'))
    .toMatchObject({ cacheWrite1hTokens: null, cacheWriteLongTokens: null, tier: null });
  for (const value of [-1, 0.5, '10', {}, null]) {
    expect(parseActivityEvent(JSON.stringify({ request_id: 'invalid', cache_creation_1h_tokens: value,
      cache_creation_long_tokens: value, tier: value })))
      .toMatchObject({ cacheWrite1hTokens: null, cacheWriteLongTokens: null, tier: null });
  }
  expect(parseActivityEvent('{"request_id":"unknown","tier":"priority"}')?.tier).toBeNull();
});

it('excludes thinking quality calls from activity and accounting', () => {
  expect(parseActivityEvent(JSON.stringify({ request_id: 'test', provider: 'claude', purpose: 'thinking-test' }))).toBeNull();
});
