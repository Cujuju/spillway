import { randomUUID } from 'node:crypto';
import { normalizeScope } from '@shared/activityScope';
import type { ArchiveDetail } from '@shared/archive';
import { tokenCost } from '@shared/modelPrices';
import { settingKey, TURN_KINDS, type TurnKind, type ThinkingSetting } from '@shared/thinking';
import { TEST_TURN_CHOICES, type CaptureGap, type TestPlan, type TestPlanRequest } from '@shared/thinkingTest';
import type { ActivityEvent } from '@shared/types';
import { kind, setting } from './activityThinking';
import { scopedTurnRequests, type RetainedTurns } from './retainedTurns';
import type { Db } from './activityDb';
import { MAX_METADATA, type ArchiveStore } from './archiveStore';
import { containsCredential, object } from './evalCaseCodec';
import { claudeTestPrompts } from './claudeTestPrompts';
import { TEST_ROUTES } from './thinkingTestCodec';

// Same approval lifetime as eval replay previews.
export const TEST_PLAN_TTL_MS = 5 * 60_000;
// Limit the cost of each standalone reply while leaving room for high-effort reasoning.
export const REPLY_TOKENS = 16_000;
// Opus 5.6 can exhaust 256 tokens before emitting any verdict, even with thinking disabled.
export const JUDGE_OUTPUT_TOKENS = 4096;
// Budget typical reasoning plus a short JSON verdict separately from the hard limit.
const ESTIMATED_JUDGE_TOKENS = 512;
// Allow both a substantial prompt and a full answer. Never grade an excerpt.
export const JUDGE_DATA_CHARS = 128_000;
const PROMPT_CHARS = JUDGE_DATA_CHARS / 2;
// Estimate cold input from text length. Output uses the recording as a rough guide.
const CHARS_PER_TOKEN = 4;
const JUDGE_INSTRUCTION_TOKENS = 200;
// The fork maps none to disabled or the model's lowest supported effort (internal/thinking/validate.go).
export const judgeSetting = (s: ThinkingSetting): ThinkingSetting => ({ ...s, effort: 'none' });
export interface TestSample { turnAt: string; traceId: string | null; kind: TurnKind; prompt: string; outputTokens: number }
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
export type TestExchange = Pick<ArchiveDetail, 'method' | 'path' | 'format' | 'state' | 'request' | 'requestCut' | 'requestDecoded' | 'requestEncoding' | 'previewOnly'>;
const CLIENT_NOTICES = [
  /^(?:Delegated task |Update on (?:delegated task |pull request #\d+ )|Note: the T3 server restarted)/i,
  /^Continue (?:from )?where you left off\.(?:$| Your last turn)/i,
  /^(?:\[Request interrupted|<task-notification>|<local-command-|<command-(?:name|message)>|<teammate-message|\[T3 Code)/i,
];
const NO_PROMPT = 'no standalone user text in the recorded request';

function promptText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) throw new Error(NO_PROMPT);
  return content.map(block => {
    if (!object(block) || !['text', 'input_text'].includes(String(block.type)) || typeof block.text !== 'string') throw new Error(NO_PROMPT);
    return block.text;
  }).join('\n');
}

/** Only the latest user message. Never fall back to a previous prompt for tool continuations or attachments. */
export function capturedPrompt(d: TestExchange | null): string {
  if (!d) throw new Error(NOT_RECORDED);
  if (d.format === 'websocket') throw new Error('WebSocket request');
  if (!d.request || d.state !== 'complete' || d.requestCut || d.previewOnly) throw new Error('body incomplete');
  if (d.method !== 'POST' || !TEST_ROUTES.includes(d.path)) throw new Error('unsupported request route');
  if (!d.requestDecoded && !['', 'identity'].includes(d.requestEncoding)) throw new Error('body encoding unsupported');
  let body: unknown;
  try { body = JSON.parse(d.request); } catch { throw new Error('body incomplete'); }
  if (!object(body)) throw new Error('body incomplete');
  const responses = d.path.includes('responses');
  const input = responses ? body.input : body.messages;
  const last = Array.isArray(input) ? input.at(-1) : undefined;
  const text = responses && typeof input === 'string' ? input
    : object(last) && last.role === 'user' ? promptText(last.content) : '';
  return standalonePrompt(text);
}

function standalonePrompt(text: string): string {
  const prompt = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').trim();
  if (!prompt || /^(?:<environment_context>|<user_instructions>|# AGENTS\.md instructions for )/i.test(prompt)) throw new Error(NO_PROMPT);
  if (prompt.length > PROMPT_CHARS) throw new Error('prompt too long to grade in full');
  if (CLIENT_NOTICES.some(pattern => pattern.test(prompt))) throw new Error('automated client message');
  if (/<assistant_citation|\[assistant-quote-\d+\]|<t3_context\b|\[Attached image|Untrusted captured-window data/i.test(prompt)) throw new Error('prompt includes attached context');
  if (containsCredential(prompt)) throw new Error('possible credential in prompt');
  return prompt;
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
  if (req.alternatives.some((a) => a.provider !== req.setting.provider) || new Set([req.setting, ...req.alternatives].map(settingKey)).size !== req.alternatives.length + 1) throw new Error('Alternatives must be distinct settings from the same provider');
  if (req.assessment !== undefined && req.assessment !== 'reply' && req.assessment !== 'completion') throw new Error('Invalid test assessment');
  const localLogs = req.source === 'claude-code';
  if (localLogs && (req.setting.provider !== 'claude' || shared)) throw new Error('Claude Code history requires local Claude turns');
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
      if (localLogs) {
        selected.push({ turnAt: t.first.at, kind: kind({ first: t.first, requests: scoped }), candidates: [{ event: t.first, capture: {} }] });
        continue;
      }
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
  if (localLogs) {
    const prompts = await claudeTestPrompts(turns.map(t => t.candidates[0]!.event));
    const unique = new Map<string, TestSample>();
    for (const turn of turns) {
      const e = turn.candidates[0]!.event;
      if (e.failed) { skip('failed request'); continue; }
      const content = prompts.get(e);
      if (content === undefined) { skip('no matching local Claude Code prompt'); continue; }
      try {
        const prompt = standalonePrompt(promptText(content));
        if (unique.has(prompt)) { skip('duplicate prompt'); continue; }
        unique.set(prompt, { prompt, kind: turn.kind, turnAt: turn.turnAt, traceId: e.traceId ?? null, outputTokens: e.outputTokens });
      } catch (error) { skip((error as Error).message); }
    }
    return finishPlan(req, turns, stratify([...unique.values()], req.turns), unique.size, 0, skipped);
  }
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
  const seen = new Set<string>();
  let replayableTurns = available.length, clickhouseTurns = 0;
  // Randomize each kind once; failed validation consumes a candidate, never a sample slot.
  const pools = TURN_KINDS.map((kind) => stratify(available.filter((t) => t.kind === kind), available.length));
  while (samples.length < req.turns && pools.some((pool) => pool.length)) {
    for (const pool of pools) {
      if (samples.length >= req.turns) break;
      while (pool.length) {
        const candidate = pool.pop()!;
        let sample: TestSample | undefined, reason = 'body incomplete';
        for (const e of candidate.candidates) {
          try {
            const detail = e.capture.detail ? await e.capture.detail() : archive.detail(e.event.traceId!);
            const prompt = capturedPrompt(detail);
            if (seen.has(prompt)) { reason = 'duplicate prompt'; break; }
            seen.add(prompt);
            sample = { prompt, turnAt: candidate.turnAt, traceId: e.event.traceId!, kind: candidate.kind, outputTokens: e.event.outputTokens };
            if (e.capture.detail) clickhouseTurns++;
            break;
          } catch (error) { reason = (error as Error).message; }
        }
        if (sample) { samples.push(sample); break; }
        replayableTurns--; skip(reason);
      }
    }
  }
  return finishPlan(req, turns, samples, replayableTurns, clickhouseTurns, skipped);
}

function finishPlan(req: TestPlanRequest, turns: TestTurn[], samples: TestSample[], replayableTurns: number, clickhouseTurns: number,
  skipped: Map<string, { turns: number; cause?: CaptureGap }>): PreparedTest {
  const shares = Object.fromEntries(TURN_KINDS.map((k) => [k, turns.length ? turns.filter(t => t.kind === k).length / turns.length : 0])) as Record<TurnKind, number>;
  const settings = [req.setting, ...req.alternatives];
  const estimatedCostUsd = samples.reduce((total, sample) => {
    const input = Math.ceil(sample.prompt.length / CHARS_PER_TOKEN);
    const output = Math.min(sample.outputTokens, REPLY_TOKENS);
    // Budget one shared screening call and its requirements in each grade. Exclusions cost only the screening call.
    const completion = req.assessment === 'completion';
    const judgeCost = (tokens: number) => coldCost(judgeSetting(req.setting), input + tokens + JUDGE_INSTRUCTION_TOKENS, ESTIMATED_JUDGE_TOKENS);
    if (completion) total += judgeCost(0);
    const judge = judgeCost(output + (completion ? ESTIMATED_JUDGE_TOKENS : 0));
    return total + settings.reduce((sum, target) => sum + coldCost(target, input, output) + judge, 0);
  }, 0);
  return { samples, shares, plan: { mode: 'prompt', assessment: req.assessment, source: req.source ?? 'captures', id: randomUUID(), setting: req.setting, alternatives: req.alternatives, sampled: TURN_KINDS.map((kind) => ({ kind, turns: samples.filter((s) => s.kind === kind).length })), eligibleTurns: turns.length, replayableTurns, clickhouseTurns, skipped: [...skipped].map(([reason, { turns, cause }]) => (cause ? { reason, turns, cause } : { reason, turns })).sort((a, b) => b.turns - a.turns), estimatedCostUsd, expiresAt: new Date(Date.now() + TEST_PLAN_TTL_MS).toISOString() } };
}
