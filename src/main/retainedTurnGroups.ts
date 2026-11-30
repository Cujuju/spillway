import { inScope, type ActivityScope } from '@shared/activityScope';
import { stepHasThinking, type ActivityEvent } from '@shared/types';

/** A retained request with the cost its usage identity counted, when it has one. */
export type Request = ActivityEvent & { costUsd?: number };
export interface Turn { first: Request; requests: Request[] }
export interface Grouped { turns: Turn[]; excluded: Request[] }

/** Scoped requests for a turn whose root request is itself in scope; empty when the root is filtered out. */
export function scopedTurnRequests(turn: Turn, scope: ActivityScope): Request[] {
  return inScope(scope, turn.first) ? turn.requests.filter((e) => inScope(scope, e)) : [];
}

/** Counts non-compaction steps and thinking steps for one turn's scoped requests; null when any step's thinking presence is unknown. */
export function measureTurnSteps(requests: readonly Request[]): { steps: number; thinkingSteps: number | null } {
  let steps = 0;
  let thinkingSteps: number | null = 0;
  for (const e of requests) {
    if (e.sessionKind === 'compaction') continue;
    steps += 1;
    if (thinkingSteps !== null) {
      const has = stepHasThinking(e);
      if (has === null) thinkingSteps = null;
      else if (has) thinkingSteps += 1;
    }
  }
  return { steps, thinkingSteps };
}

/** Requests must arrive oldest first. Subagent and compaction sessions join the parent turn active at their first request. */
export function group(requests: Request[]): Grouped {
  const sessions = new Map<string, Request[]>();
  const excluded: Request[] = [];
  for (const e of requests) {
    if (!e.sessionId) { excluded.push(e); continue; }
    const list = sessions.get(e.sessionId) ?? [];
    list.push(e); sessions.set(e.sessionId, list);
  }
  const attached = (list: Request[]) => list.some((e) => e.sessionKind === 'subagent' || e.sessionKind === 'compaction' && e.parentSessionId);
  const roots = new Map<string, Turn[]>();
  const turns: Turn[] = [];
  for (const [id, list] of sessions) {
    if (attached(list)) continue;
    let active: Turn | undefined;
    for (const e of list) {
      if (!e.turnKey) { excluded.push(e); active = undefined; continue; }
      if (!active || active.first.turnKey !== e.turnKey) {
        active = { first: e, requests: [] }; turns.push(active);
        const own = roots.get(id) ?? []; own.push(active); roots.set(id, own);
      }
      active.requests.push(e);
    }
  }
  for (const [id, list] of sessions) {
    if (!attached(list)) continue;
    const seen = new Set([id]);
    let parent = list.find((e) => e.parentSessionId)?.parentSessionId;
    while (parent && !roots.has(parent) && !seen.has(parent)) {
      seen.add(parent); parent = sessions.get(parent)?.find((e) => e.parentSessionId)?.parentSessionId;
    }
    const active = parent ? roots.get(parent)?.findLast((t) => Date.parse(t.first.at) <= Date.parse(list[0]!.at)) : undefined;
    if (active) active.requests.push(...list); else excluded.push(...list);
  }
  return { turns, excluded };
}
