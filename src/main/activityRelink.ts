import type { Db } from './activityDb';
import type { RequestRow } from './activityRequestRow';
import { relabelIdentities, type IdentityRow } from './usageLedger';

/** Backfills `parentSessionId` and `sessionKind: 'subagent'` onto retained rows whose parent link arrived late. */
export function relinkRequestParents(openDb: () => Db, knownParents: Map<string, string>, parents: ReadonlyMap<string, string>): boolean {
  const pending: [string, string][] = [];
  for (const [child, parent] of parents) {
    if (child && parent && child !== parent && knownParents.get(child) !== parent) pending.push([child, parent]);
  }
  if (!pending.length) return false;
  const byChild = new Map(pending);
  const ids = JSON.stringify([...byChild.keys()]);
  const db = openDb();
  const changed = db.transaction(() => {
    const rows = db.prepare(`SELECT id, event FROM requests WHERE json_extract(event, '$.sessionId') IN (SELECT value FROM json_each(?)) AND json_extract(event, '$.parentSessionId') IS NULL`).all(ids) as RequestRow[];
    if (!rows.length) return false;
    const update = db.prepare('UPDATE requests SET event = ? WHERE id = ?');
    for (const row of rows) {
      const e = JSON.parse(row.event) as Record<string, unknown>;
      const parent = typeof e.sessionId === 'string' ? byChild.get(e.sessionId) : undefined;
      if (!parent || parent === e.sessionId) continue;
      update.run(JSON.stringify({ ...e, parentSessionId: parent, sessionKind: 'subagent' }), row.id);
    }
    return true;
  }).immediate();
  for (const [child, parent] of pending) knownParents.set(child, parent);
  return changed;
}

export function unattributedAntigravityCheckpoints(db: Db): { path: string }[] {
  const missing = db.prepare("SELECT 1 FROM requests WHERE json_extract(event, '$.provider') = 'antigravity' AND json_extract(event, '$.source') = 'client-log' AND json_extract(event, '$.authIndex') IS NULL LIMIT 1").get()
    ?? db.prepare("SELECT 1 FROM usage_identities WHERE provider = 'antigravity' AND source = 'client-log' AND json_extract(event, '$.authIndex') IS NULL LIMIT 1").get();
  return missing ? db.prepare('SELECT path FROM client_log_checkpoints').all() as { path: string }[] : [];
}

export function relinkAntigravityAccounts(db: Db, bySession: ReadonlyMap<string, string>, bumpBucketWatermark: () => number): boolean {
  return db.transaction(() => {
    let updated = false;
    const updateReq = db.prepare('UPDATE requests SET event = ? WHERE id = ?');
    for (const row of db.prepare("SELECT id, event FROM requests WHERE json_extract(event, '$.provider') = 'antigravity' AND json_extract(event, '$.source') = 'client-log' AND json_extract(event, '$.authIndex') IS NULL").all() as { id: number; event: string }[]) {
      const e = JSON.parse(row.event) as Record<string, unknown>;
      const authIndex = typeof e.sessionId === 'string' ? bySession.get(e.sessionId) : undefined;
      if (!authIndex) continue;
      updateReq.run(JSON.stringify({ ...e, authIndex }), row.id);
      updated = true;
    }
    const identityRows = db.prepare("SELECT * FROM usage_identities WHERE provider = 'antigravity' AND source = 'client-log' AND json_extract(event, '$.authIndex') IS NULL").all() as IdentityRow[];
    if (relabelIdentities(db, identityRows, (_row, e) => {
      const authIndex = typeof e.sessionId === 'string' ? bySession.get(e.sessionId) : undefined;
      return authIndex ? { authIndex } : null;
    })) updated = true;
    if (updated) bumpBucketWatermark();
    return updated;
  }).immediate();
}
