import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import type { ActivityEvent } from '@shared/types';
import { ARCHIVE_SUFFIX, archiveChunks } from './clientLogArchive';
import { parseLogRecord } from './clientLogParser';
import { nativeConversationId, readClaudeFiles } from './conversationNames';

/** A retained turn's first response must belong to this session and follow this user message. */
async function readSession(file: string, session: string, events: ActivityEvent[], prompts: Map<ActivityEvent, unknown>) {
  const messages = new Map(events.filter(e => e.upstreamId).map(e => [e.upstreamId, e]));
  const turns = new Map(events.filter(e => !e.upstreamId && e.turnKey).map(e => [e.turnKey, e]));
  const input = file.endsWith(ARCHIVE_SUFFIX) ? Readable.from(archiveChunks(file, 0)) : createReadStream(file);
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
