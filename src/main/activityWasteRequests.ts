import type { WasteQuery } from '@shared/activityWaste';
import type { ActivityEvent } from '@shared/types';
import type { Db } from './activityDb';
import { scopeClause } from './activityRequestReads';
import { dayWindow, RETAINED_TURNS_SQL } from './retainedTurns';
import { retainedDaySql } from './requestPrune';

/** Keeps SQLite IN-clause parameter counts well below SQLITE_MAX_VARIABLE_NUMBER. */
const SESSION_QUERY_CHUNK = 500;

export interface SessionPredecessor {
  atMs: number;
  model: string;
  effort: string | null;
}

interface TimelineRow {
  id: number;
  sessionId: string;
  at: string;
  model: string;
  effort: string | null;
}

interface WasteRow { id: number; atMs: number; e: ActivityEvent }

/** Sessions whose predecessors may include a row outside the selected requests. */
export function partialSessions(db: Db, rows: readonly WasteRow[]): Set<string> {
  const counts = new Map<string, number>();
  for (const { e: { sessionId } } of rows) if (sessionId) counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1);
  if (!counts.size) return new Set();
  const sizes = db.prepare(RETAINED_TURNS_SQL.sessionSizes).all(JSON.stringify([...counts.keys()])) as { id: string; requests: number }[];
  return new Set(sizes.filter(({ id, requests }) => requests !== counts.get(id)).map(({ id }) => id));
}

/** Resolves each in-range row's true preceding retained request in the same session, unaffected by range/scope cuts. */
export function sessionPredecessors(db: Db, sessionIds: readonly string[], to: number): Map<number, SessionPredecessor> {
  const bySession = new Map<string, { id: number; atMs: number; model: string; effort: string | null }[]>();
  for (let i = 0; i < sessionIds.length; i += SESSION_QUERY_CHUNK) {
    const chunk = sessionIds.slice(i, i + SESSION_QUERY_CHUNK);
    const sql = `SELECT id, json_extract(event, '$.sessionId') AS sessionId, json_extract(event, '$.at') AS at,
      coalesce(json_extract(event, '$.effectiveModel'), json_extract(event, '$.model')) AS model,
      json_extract(event, '$.reasoningEffort') AS effort
      FROM requests WHERE json_extract(event, '$.sessionId') IN (${chunk.map(() => '?').join(', ')})`;
    for (const row of db.prepare(sql).all(...chunk) as TimelineRow[]) {
      const atMs = Date.parse(row.at);
      if (!Number.isFinite(atMs) || atMs > to) continue;
      let list = bySession.get(row.sessionId);
      if (!list) { list = []; bySession.set(row.sessionId, list); }
      list.push({ id: row.id, atMs, model: row.model, effort: row.effort ?? null });
    }
  }
  const pred = new Map<number, SessionPredecessor>();
  for (const list of bySession.values()) {
    list.sort((a, b) => a.atMs - b.atMs || a.id - b.id);
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1]!;
      pred.set(list[i]!.id, { atMs: prev.atMs, model: prev.model, effort: prev.effort });
    }
  }
  return pred;
}

export function readWasteRows(db: Db, q: WasteQuery, to: number): WasteRow[] {
  const clause = scopeClause(q.scope);
  let rawRows: { id: number; event: string }[];
  if (q.from === null) {
    const upperDay = dayWindow(to, to).to;
    const sql = `SELECT id, event FROM requests WHERE day <= ? AND ${retainedDaySql()}${clause ? ` AND ${clause.sql}` : ''}`;
    rawRows = db.prepare(sql).all(upperDay, ...(clause?.params ?? [])) as { id: number; event: string }[];
  } else {
    // Bound stored day by Earth's UTC-12..UTC+14 span so requests_by_day serves the range without dropping timezone-shifted rows.
    const win = dayWindow(q.from, to);
    const sql = `SELECT id, event FROM requests WHERE day BETWEEN ? AND ? AND ${retainedDaySql()}${clause ? ` AND ${clause.sql}` : ''}`;
    rawRows = db.prepare(sql).all(win.from, win.to, ...(clause?.params ?? [])) as { id: number; event: string }[];
  }
  return rawRows
    .map((r) => { const e = JSON.parse(r.event) as ActivityEvent; return { id: r.id, atMs: Date.parse(e.at), e }; })
    .filter((r) => Number.isFinite(r.atMs) && (q.from === null || r.atMs >= q.from) && r.atMs <= to)
    .sort((a, b) => a.atMs - b.atMs || a.id - b.id);
}
