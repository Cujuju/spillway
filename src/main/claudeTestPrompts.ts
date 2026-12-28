import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import type { ContextMessage } from '@shared/thinkingTest';
import { AMBIGUOUS, checkedText, contextTask, INCOMPLETE_OUTCOME, JUDGE_DATA_CHARS, type ExtractedTask } from './testPromptContent';
import type { ActivityEvent } from '@shared/types';
import { ARCHIVE_SUFFIX, archiveChunks } from './clientLogArchive';
import { parseLogRecord } from './clientLogParser';
import { nativeConversationId, readClaudeFiles } from './conversationNames';

const transcript = (file: string) => file.endsWith(ARCHIVE_SUFFIX) ? Readable.from(archiveChunks(file, 0)) : createReadStream(file);

/** A retained turn's first response must belong to this session and follow this user message. */
async function readSession(file: string, session: string, events: ActivityEvent[], prompts: Map<ActivityEvent, unknown>) {
  const messages = new Map(events.filter(e => e.upstreamId).map(e => [e.upstreamId, e]));
  const turns = new Map(events.filter(e => !e.upstreamId && e.turnKey).map(e => [e.turnKey, e]));
  const input = transcript(file);
  let pending: { turnKey: string; content: unknown } | undefined;
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!/"type"\s*:\s*"(user|assistant)"/.test(line)) continue;
      const row = parseLogRecord(line);
      if (!row || row.sessionId !== session || row.isSidechain || row.agentId) continue;
      if (row.type === 'user') {
        if (row.isMeta) continue;
        pending = undefined;
        if (row.isCompactSummary || row.message?.role !== 'user') continue;
        const key = row.promptId || row.uuid || row.timestamp;
        if (typeof key === 'string') pending = { turnKey: 'claude:' + key, content: row.message.content };
      } else if (row.type === 'assistant' && pending) {
        const user = pending;
        pending = undefined;
        if (row.isApiErrorMessage || row.message?.model === '<synthetic>') continue;
        const event = messages.get(row.message?.id) ?? turns.get(user.turnKey);
        if (!event) continue;
        prompts.set(event, user.content);
        messages.delete(event.upstreamId);
        turns.delete(user.turnKey);
        if (!messages.size && !turns.size) break;
      }
    }
  } finally { input.destroy(); }
}

/** Only read transcripts for scoped, retained local turns. Never use a session ID as a filesystem path. */
export async function claudeTestPrompts(events: ActivityEvent[]) {
  const files = await readClaudeFiles('evaluation');
  const sessions = new Map<string, ActivityEvent[]>();
  for (const event of events) {
    const native = event.sessionId && nativeConversationId(event.sessionId);
    if (!native || native.client !== 'claude' || event.failed || event.sessionKind !== 'root') continue;
    const list = sessions.get(native.id) ?? [];
    list.push(event);
    sessions.set(native.id, list);
  }
  const prompts = new Map<ActivityEvent, unknown>();
  for (const [id, selected] of sessions) {
    const file = files.get(id + '.jsonl') ?? files.get(id + '.jsonl' + ARCHIVE_SUFFIX);
    if (!file) continue;
    try { await readSession(file, id, selected, prompts); }
    catch { /* A moved or unreadable transcript leaves unmatched turns unavailable. */ }
  }
  return prompts;
}

type Match = ExtractedTask | string;
interface Exchange {
  key: string;
  prompt: string;
  responses: string[];
  tools: Set<string>;
  blocks: unknown[];
  stop?: string;
  problem?: string;
  chars: number;
}

/** Only the current turn and its immediate predecessor can contribute text. */
async function contextSession(file: string, session: string, turns: ActivityEvent[][]) {
  const selected = new Map(turns.map(events => [events[0]!.turnKey, events]));
  const matches = new Map<ActivityEvent, Match>();
  const input = transcript(file);
  let previous: ContextMessage[] = [];
  let active: Exchange | undefined;
  // Track linear tip UUIDs across benign turn-end/progress metadata without bridging compactions or branches.
  let chain = new Set<string>();
  function finish() {
    const current = active;
    active = undefined;
    const history = previous;
    previous = [];
    if (!current) return;
    const events = selected.get(current.key);
    const first = events?.[0];
    try {
      if (current.problem) throw new Error(current.problem);
      if (current.tools.size || current.stop !== 'end_turn') throw new Error(INCOMPLETE_OUTCOME);
      const outcome = checkedText(current.blocks, true);
      previous = [{ role: 'user', text: current.prompt }, { role: 'assistant', text: outcome }];
      if (!first || !events) return;
      if (matches.has(first) || events.length !== current.responses.length ||
        events.some((e, i) => e.upstreamId && e.upstreamId !== current.responses[i])) throw new Error(AMBIGUOUS);
      matches.set(first, contextTask(history, current.prompt, outcome));
    } catch (error) {
      if (first) matches.set(first, (error as Error).message);
    }
  }
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      const row = parseLogRecord(line);
      if (!row) {
        if (active) active.problem = AMBIGUOUS;
        previous = [];
        chain.clear();
        continue;
      }
      if (row.sessionId !== session || row.isSidechain || row.agentId) continue;
      if (row.type === 'progress' || (row.type === 'system' && (row.subtype === 'turn_duration' || row.subtype === 'stop_hook_summary'))) {
        if (typeof row.uuid === 'string' && typeof row.parentUuid === 'string' && chain.has(row.parentUuid)) chain.add(row.uuid);
        continue;
      }
      if (row.type === 'system') {
        if (active) active.problem = AMBIGUOUS;
        previous = [];
        chain.clear();
        continue;
      }
      if (row.type !== 'user' && row.type !== 'assistant') continue;
      const linked = !('parentUuid' in row) || (typeof row.parentUuid === 'string' && chain.has(row.parentUuid));
      chain = new Set(typeof row.uuid === 'string' ? [row.uuid] : []);
      const message = row.message;
      if (row.type === 'user') {
        const blocks = message?.content;
        if (Array.isArray(blocks) && blocks.length && blocks.every(b => b?.type === 'tool_result')) {
          if (active && (!linked || active.stop !== 'tool_use' || blocks.some(b => !active?.tools.delete(b.tool_use_id)))) active.problem = AMBIGUOUS;
          continue;
        }
        finish();
        if (!linked) previous = [];
        if (row.isMeta || row.isCompactSummary || message?.role !== 'user') { previous = []; continue; }
        const key = row.promptId || row.uuid || row.timestamp;
        if (typeof key !== 'string') { previous = []; continue; }
        active = { key: 'claude:' + key, prompt: '', responses: [], tools: new Set(), blocks: [], chars: 0 };
        try { active.prompt = checkedText(blocks); } catch (error) { active.problem = (error as Error).message; }
        continue;
      }
      if (!active || active.problem) continue;
      if (!linked || row.isApiErrorMessage || message?.model === '<synthetic>' || message?.role !== 'assistant' ||
        typeof message.id !== 'string' || !message.id || !Array.isArray(message.content)) {
        active.problem = AMBIGUOUS;
        continue;
      }
      if (message.id !== active.responses.at(-1)) {
        if (active.responses.length && (active.stop !== 'tool_use' || active.tools.size || active.responses.includes(message.id))) { active.problem = AMBIGUOUS; continue; }
        active.responses.push(message.id);
        active.stop = undefined;
        active.blocks = [];
        active.chars = 0;
      }
      if (active.stop) { active.problem = AMBIGUOUS; continue; }
      active.stop = message.stop_reason;
      for (const block of message.content) {
        if (block?.type === 'thinking' || block?.type === 'redacted_thinking') continue;
        if (block?.type === 'tool_use') {
          if (typeof block.id !== 'string' || !block.id || active.tools.has(block.id)) { active.problem = AMBIGUOUS; break; }
          active.tools.add(block.id);
          continue;
        }
        if (block?.type !== 'text' || typeof block.text !== 'string') { active.problem = INCOMPLETE_OUTCOME; break; }
        active.chars += block.text.length + 1;
        if (active.chars > JUDGE_DATA_CHARS) { active.problem = 'answer too long to review in full'; break; }
        active.blocks.push(block);
      }
    }
    finish();
    return matches;
  } finally { input.destroy(); }
}

export async function claudeContextTasks(turns: ActivityEvent[][]) {
  const files = await readClaudeFiles('evaluation');
  const sessions = new Map<string, ActivityEvent[][]>();
  for (const events of turns) {
    const first = events[0]!;
    const native = first.sessionId && nativeConversationId(first.sessionId);
    if (!native || native.client !== 'claude' || first.sessionKind !== 'root') continue;
    const list = sessions.get(native.id) ?? [];
    list.push(events);
    sessions.set(native.id, list);
  }
  const matches = new Map<ActivityEvent, Match>();
  for (const [id, selected] of sessions) {
    const file = files.get(id + '.jsonl'), archived = files.get(id + '.jsonl' + ARCHIVE_SUFFIX);
    if (file && archived) { for (const events of selected) matches.set(events[0]!, AMBIGUOUS); continue; }
    const path = file ?? archived;
    if (!path) continue;
    try {
      for (const [event, task] of await contextSession(path, id, selected)) matches.set(event, task);
    } catch { /* Discard partial reads. */ }
  }
  return matches;
}
