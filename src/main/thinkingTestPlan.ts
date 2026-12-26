import { randomUUID } from 'node:crypto';
import { normalizeScope } from '@shared/activityScope';
import type { ArchiveDetail } from '@shared/archive';
import { promptTokens, tokenCost } from '@shared/modelPrices';
import { settingKey, TURN_KINDS, type TurnKind, type ThinkingSetting } from '@shared/thinking';
import { TEST_TURN_CHOICES, type CaptureGap, type TestPlan, type TestPlanRequest } from '@shared/thinkingTest';
import type { ActivityEvent } from '@shared/types';
import { kind, setting } from './activityThinking';
import { scopedTurnRequests, type RetainedTurns } from './retainedTurns';
import type { Db } from './activityDb';
import { MAX_METADATA, type ArchiveStore } from './archiveStore';
import { object } from './evalCaseCodec';
import { assembleResponse, nextMove, TEST_ROUTES } from './thinkingTestCodec';

// Same approval lifetime as eval replay previews.
export const TEST_PLAN_TTL_MS = 5 * 60_000;
// Bounded judge context: request tail and two next moves, plus instruction overhead.
export const JUDGE_CONTEXT_CHARS = 6000;
export const JUDGE_INPUT_TOKENS = 6000;
export const JUDGE_OUTPUT_TOKENS = 256;
// The fork maps none to disabled or the model's lowest supported effort (internal/thinking/validate.go).
export const judgeSetting = (s: ThinkingSetting): ThinkingSetting => ({ ...s, effort: 'none' });
export interface TestSample { turnAt: string; traceId: string | null; kind: TurnKind; route: string; body: Record<string, unknown>; response: string; event: ActivityEvent }
export interface PreparedTest { plan: TestPlan; samples: TestSample[]; shares: Record<TurnKind, number> }
/** The body budget is set in whole MiB (RequestCapture.tsx). */
const MIB = 1024 * 1024;
/** Entry reasons that mean capture was off when the request ran (archiveStore.ts). */
const CAPTURE_OFF_REASONS = new Set(['metadata-only', 'capture-disabled']);
type CaptureWindow = ReturnType<ArchiveStore['captureWindow']>;
const NOT_RECORDED = 'no body recorded (the proxy did not deliver it)';
/** Why a request has no recorded body; null when it has one. */
export function captureGap(e: ActivityEvent, m: ReturnType<ArchiveStore['captureMetadata']>, w: CaptureWindow): { cause: CaptureGap; reason: string } | null {
  if (!e.traceId) return { cause: 'local-log', reason: 'local-log turn (never went through the proxy)' };
  if (!m) {
    return w.trimmedThrough && Date.parse(e.at) <= Date.parse(w.trimmedThrough)
      ? { cause: 'aged-out', reason: `trimmed by the archive's ${MAX_METADATA.toLocaleString('en-US')}-entry limit` }
      : { cause: 'not-recorded', reason: NOT_RECORDED };
  }
  if (m.bytes) return null;
  if (m.state === 'pending') return { cause: 'pending', reason: 'body not ingested yet (capture is catching up)' };
  if (m.state === 'expired') return { cause: 'expired', reason: `body expired or evicted (keeps ${w.policy.retentionDays} days, ${w.policy.maxBytes / MIB} MiB budget)` };
  if (CAPTURE_OFF_REASONS.has(m.reason)) return { cause: 'capture-off', reason: 'request capture was off then' };
  return { cause: 'not-recorded', reason: NOT_RECORDED };
}
export type TestExchange = Pick<ArchiveDetail, 'method' | 'path' | 'format' | 'state' | 'request' | 'response' | 'requestCut' | 'responseCut' | 'requestDecoded' | 'responseDecoded' | 'requestEncoding' | 'responseEncoding' | 'previewOnly'>;
export function capturedRequest(d: TestExchange | null): { route: string; body: Record<string, unknown>; response: string } {
  if (!d) throw new Error(NOT_RECORDED);
  if (d.format === 'websocket') throw new Error('WebSocket turn depends on earlier server state');
  if (!d.request || !d.response) throw new Error('body incomplete');
  if (d.state !== 'complete' || d.previewOnly || d.requestCut || d.responseCut) throw new Error('body incomplete');
  if (d.method !== 'POST' || !TEST_ROUTES.includes(d.path)) throw new Error('unsupported request route');
  if ((!d.requestDecoded && !['', 'identity'].includes(d.requestEncoding)) || (!d.responseDecoded && !['', 'identity'].includes(d.responseEncoding))) throw new Error('body encoding unsupported');
  let body: unknown;
  try { body = JSON.parse(d.request); } catch { throw new Error('body incomplete'); }
  if (!object(body) || typeof body.model !== 'string' || !body.model) throw new Error('body incomplete');
  if (Array.isArray(body.input) && body.input.some((item) => object(item) && item.type === 'item_reference')) throw new Error('request depends on earlier server state');
  if (Array.isArray(body.tools) && body.tools.some((tool) => !object(tool) || typeof tool.type === 'string' && !['function', 'custom'].includes(tool.type) && !(d.path === '/v1/messages' && /^(bash|text_editor|computer)_/.test(tool.type)))) throw new Error('server-executed tools cannot be replayed');
  if (body.previous_response_id || body.conversation) throw new Error('request depends on earlier server state');
  if (d.path.includes('responses') ? !body.input : !Array.isArray(body.messages)) throw new Error('body incomplete');
  try { nextMove(assembleResponse(d.response)); } catch { throw new Error('response incomplete'); }
  return { route: d.path, body, response: d.response };
}
export function stratify<T extends { kind: TurnKind }>(items: T[], count: number, random = Math.random): T[] {
  const pools = TURN_KINDS.map((kind) => items.filter((x) => x.kind === kind));
  // Fisher-Yates gives every retained turn equal probability within its kind.
  for (const pool of pools) for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [pool[i], pool[j]] = [pool[j]!, pool[i]!]; }
  const selected: T[] = [];
  while (selected.length < count && pools.some((p) => p.length)) for (const pool of pools) { if (pool.length && selected.length < count) selected.push(pool.pop()!); }
  return selected;
}
export function coldCost(s: ThinkingSetting, inputTokens: number, outputTokens: number): number {
  const priced = tokenCost(s.provider, s.model, Date.now(), { inputTokens, outputTokens, cachedTokens: 0, cacheWriteTokens: 0 });
  if (!priced) throw new Error(`No list price for ${s.model}`); return priced.usd;
}
type TestArchive = Pick<ArchiveStore, 'captureMetadata' | 'captureWindow' | 'detail'>;
type Skip = { reason: string; cause?: CaptureGap };
export interface TestCapture {
  metadata?: Pick<TestExchange, 'format' | 'state' | 'method' | 'path'>;
  gap?: Skip;
  detail?: () => Promise<TestExchange>;
}
interface Candidate { event: ActivityEvent; capture: TestCapture }
interface TestTurn { turnAt: string; kind: TurnKind; candidates: Candidate[] }
export interface SharedCaptures {
  origin(e: ActivityEvent): string | undefined;
  queue(origin: string | undefined, trace: string, capture: TestCapture): void;
  load(): Promise<void>;
}

export async function prepareTest(db: Db, archive: TestArchive, req: TestPlanRequest, retained: Pick<RetainedTurns, 'snapshot'>, shared?: SharedCaptures): Promise<PreparedTest> {
  if (!req || !TEST_TURN_CHOICES.some((n) => n === req.turns) || !req.alternatives.length || !Number.isFinite(req.query.from) || !Number.isFinite(req.query.to) || req.query.from > req.query.to) throw new Error('Invalid thinking test request');
  if (req.alternatives.some((a) => a.provider !== req.setting.provider) || new Set(req.alternatives.map(settingKey)).size !== req.alternatives.length) throw new Error('Alternatives must be distinct settings from the same provider');
  const scope = normalizeScope(req.query.scope);
  // Resolve source identities and local eligibility in one snapshot. Never hold a transaction across network reads.
  const turns = retained.snapshot(db, get => {
    const window = archive.captureWindow();
    const selected: TestTurn[] = [];
    for (const t of get(req.query.from, req.query.to).turns) {
      const at = Date.parse(t.first.at);
      if (!Number.isFinite(at) || at < req.query.from || at > req.query.to || settingKey(setting(t.first)) !== settingKey(req.setting)) continue;
      const scoped = scopedTurnRequests(t, scope);
      if (!scoped.length) continue;
      const candidates: Candidate[] = [];
      for (const e of scoped) {
        if (e.sessionKind === 'subagent' || e.sessionId !== t.first.sessionId || settingKey(setting(e)) !== settingKey(req.setting)) continue;
        const capture: TestCapture = {};
        candidates.push({ event: e, capture });
        if (e.failed || e.sessionKind === 'compaction') {
          capture.gap = { reason: e.failed ? 'failed request' : 'compaction request' };
          continue;
        }
        const origin = shared?.origin(e);
        const local = origin === undefined;
        const metadata = local && e.traceId ? archive.captureMetadata(e.traceId) : null;
        const gap = captureGap(e, metadata, metadata ? window : archive.captureWindow());
        if (metadata && !gap) capture.metadata = metadata;
        else {
          capture.gap = !local && e.traceId ? { reason: 'no exported body in ClickHouse' } : gap ?? undefined;
          if (e.traceId) shared?.queue(origin, e.traceId, capture);
        }
      }
      selected.push({ turnAt: t.first.at, kind: kind({ first: t.first, requests: scoped }), candidates });
    }
    return selected;
  });
  if (shared) await shared.load();
  const available: TestTurn[] = [], skipped = new Map<string, { turns: number; cause?: CaptureGap }>();
  const skip = (reason: string, cause?: CaptureGap) => skipped.set(reason, { turns: (skipped.get(reason)?.turns ?? 0) + 1, cause });
  for (const turn of turns) {
    const candidates = [];
    let why: Skip = { reason: NOT_RECORDED, cause: 'not-recorded' };
    for (const candidate of turn.candidates) {
      const { metadata, gap } = candidate.capture;
      if (!metadata) { why = gap ?? why; continue; }
      if (metadata.format === 'websocket') { why = { reason: 'WebSocket turn depends on earlier server state' }; continue; }
      if (metadata.state !== 'complete') { why = { reason: 'body incomplete' }; continue; }
      if (metadata.method !== 'POST' || !TEST_ROUTES.includes(metadata.path)) { why = { reason: 'unsupported request route' }; continue; }
      candidates.push(candidate);
    }
    if (candidates.length) available.push({ ...turn, candidates });
    else skip(why.reason, why.cause);
  }
  const samples: TestSample[] = [];
  let replayableTurns = available.length, clickhouseTurns = 0;
  // Randomize each kind once; failed validation consumes a candidate, never a sample slot.
  const pools = TURN_KINDS.map((kind) => stratify(available.filter((t) => t.kind === kind), available.length));
  while (samples.length < req.turns && pools.some((pool) => pool.length)) {
    for (const pool of pools) {
      if (samples.length >= req.turns) break;
      while (pool.length) {
        const candidate = pool.pop()!;
        let sample: TestSample | undefined, reason = 'body incomplete';
        for (const e of stratify(candidate.candidates.map(c => ({ ...c, kind: candidate.kind })), candidate.candidates.length)) {
          try {
            const detail = e.capture.detail ? await e.capture.detail() : archive.detail(e.event.traceId!);
            sample = { ...capturedRequest(detail), turnAt: candidate.turnAt, traceId: e.event.traceId!, kind: candidate.kind, event: e.event };
            if (e.capture.detail) clickhouseTurns++;
            break;
          } catch (error) { reason = (error as Error).message; }
        }
        if (sample) { samples.push(sample); break; }
        replayableTurns--; skip(reason);
      }
    }
  }
  const shares = Object.fromEntries(TURN_KINDS.map((k) => [k, turns.length ? turns.filter(t => t.kind === k).length / turns.length : 0])) as Record<TurnKind, number>;
  const estimatedCostUsd = samples.reduce((total, s) => total + req.alternatives.reduce((n, a) => n + coldCost(a, promptTokens(s.event.provider, s.event), s.event.outputTokens) + coldCost(judgeSetting(req.setting), JUDGE_INPUT_TOKENS, JUDGE_OUTPUT_TOKENS), 0), 0);
  return { samples, shares, plan: { id: randomUUID(), setting: req.setting, alternatives: req.alternatives, sampled: TURN_KINDS.map((kind) => ({ kind, turns: samples.filter((s) => s.kind === kind).length })), eligibleTurns: turns.length, replayableTurns, clickhouseTurns, skipped: [...skipped].map(([reason, { turns, cause }]) => (cause ? { reason, turns, cause } : { reason, turns })).sort((a, b) => b.turns - a.turns), estimatedCostUsd, expiresAt: new Date(Date.now() + TEST_PLAN_TTL_MS).toISOString() } };
}
