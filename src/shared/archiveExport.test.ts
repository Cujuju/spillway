import { describe, expect, it } from 'vitest';
import { archiveProvenance, PROVENANCE_TEXT_MAX, proxyProvenance } from './archiveExport';

const observed = { source: 'proxy', model: 'alias', effectiveModel: 'effective', reasoningEffort: 'high', provider: 'claude', client: 'Claude Code',
  sessionId: 'claude:s', parentSessionId: 'claude:p', sessionKind: 'subagent', failed: true, stream: false, statusCode: 429, latencyMs: 12, ttftMs: 3,
  downstreamTransport: 'http', upstreamTransport: 'websocket+http', transportFallbackReason: 'websocket_dial_failed' };

describe('archive attempt provenance', () => {
  it('writes and reads the same allowlisted fields, so no reader can drop one', () => {
    const written = proxyProvenance({ ...observed, authIndex: 'account', error: 'secret' });
    expect(written).toEqual(observed);
    expect(archiveProvenance(JSON.parse(JSON.stringify(written)))).toEqual(written);
    expect(Object.keys(proxyProvenance({})).sort()).toEqual(Object.keys(observed).sort());
  });
  it('carries only explicit booleans; older or malformed flags stay unknown', () => {
    for (const v of [true, false]) expect(archiveProvenance({ source: 'proxy', stream: v, failed: v })).toMatchObject({ stream: v, failed: v });
    for (const v of [undefined, null, 'true', 1, 0, {}]) expect(archiveProvenance({ source: 'proxy', stream: v, failed: v })).toMatchObject({ stream: null, failed: null });
  });
  it('rejects absent, legacy and non-proxy provenance', () => {
    for (const raw of [undefined, null, 'proxy', [], {}, { ...observed, source: 'client-log' }]) expect(archiveProvenance(raw)).toBeNull();
  });
  it('bounds labels and measurements', () => {
    const p = proxyProvenance({ model: 'x'.repeat(PROVENANCE_TEXT_MAX + 1), client: '', statusCode: -1, latencyMs: Number.NaN, sessionKind: 'other', upstreamTransport: 'smoke' });
    expect(p).toMatchObject({ model: 'x'.repeat(PROVENANCE_TEXT_MAX), client: null, statusCode: null, latencyMs: null, sessionKind: null, upstreamTransport: null });
  });
});
