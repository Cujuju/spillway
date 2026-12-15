import { NO_ACCOUNT_KEY } from '@shared/activityScope';
import { ACCOUNT_KEY_SQL, SOURCE_KEY_SQL, type Db } from './activityDb';
import type { RequestRow } from './activityRequestRow';
import { CHECKPOINT_SESSION_SUFFIX } from './clientLogAntigravity';
import { identityEvent, relabelIdentities, type IdentityRow } from './usageLedger';
import { fallbackKey, normalizedSession } from './usageMerge';

/** The checkpoint session form #532 first wrote (`agy:<conversation>:checkpoint`), outside the `:agent:` child form. */
const LEGACY_CHECKPOINT_SUFFIX = ':checkpoint';
const LEGACY_CHECKPOINT_SESSION_SQL = `json_extract(event, '$.sessionId') LIKE 'agy:%${LEGACY_CHECKPOINT_SUFFIX}' AND json_extract(event, '$.sessionId') NOT LIKE '%:agent:%'`;

/** Rewrites legacy Antigravity checkpoint sessions to the `:agent:` child form on requests and identities (with their fallback keys). */
export function migrateAntigravityCheckpointSessions(db: Db): void {
  const renamed = (session: string) => `${session.slice(0, -LEGACY_CHECKPOINT_SUFFIX.length)}${CHECKPOINT_SESSION_SUFFIX}`;
  const updateRequest = db.prepare('UPDATE requests SET event = ? WHERE id = ?');
  for (const row of db.prepare(`SELECT id, event FROM requests WHERE json_extract(event, '$.provider') = 'antigravity' AND ${LEGACY_CHECKPOINT_SESSION_SQL}`).all() as RequestRow[]) {
    const e = JSON.parse(row.event) as { sessionId: string };
    updateRequest.run(JSON.stringify({ ...e, sessionId: renamed(e.sessionId) }), row.id);
  }
  const updateIdentity = db.prepare('UPDATE usage_identities SET event = ?, fallback_key = ? WHERE key = ?');
  for (const row of db.prepare(`SELECT * FROM usage_identities WHERE provider = 'antigravity' AND ${LEGACY_CHECKPOINT_SESSION_SQL}`).all() as IdentityRow[]) {
    const e = JSON.parse(row.event) as { sessionId: string };
    const next = { ...row, event: JSON.stringify({ ...e, sessionId: renamed(e.sessionId) }) };
    updateIdentity.run(next.event, fallbackKey(identityEvent(next)), row.key);
  }
}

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

/**
 * Unattributed local Antigravity requests, via the account and source indexes (authIndex is never empty).
 * Built at call time: activityDb imports this module, so its constants are unset at load.
 */
const unattributedAntigravitySql = () => `${ACCOUNT_KEY_SQL} = '${NO_ACCOUNT_KEY}' AND ${SOURCE_KEY_SQL} = 'client-log' AND json_extract(event, '$.provider') = 'antigravity'`;

export function unattributedAntigravityCheckpoints(db: Db): { path: string }[] {
  const missing = db.prepare(`SELECT 1 FROM requests WHERE ${unattributedAntigravitySql()} LIMIT 1`).get()
    ?? db.prepare("SELECT 1 FROM usage_identities WHERE provider = 'antigravity' AND source = 'client-log' AND json_extract(event, '$.authIndex') IS NULL LIMIT 1").get();
  return missing ? db.prepare('SELECT path FROM client_log_checkpoints').all() as { path: string }[] : [];
}

/** `bySession` maps `agy:<conversation>` to its login's account; `:agent:` child sessions (compaction) share their conversation's. */
export function relinkAntigravityAccounts(
  db: Db,
  bySession: ReadonlyMap<string, string>,
  bumpBucketWatermark: () => number,
  accountKeyOf?: (authIndex: string) => string | undefined,
): boolean {
  const accountOf = (sessionId: unknown) => typeof sessionId === 'string' ? bySession.get(normalizedSession(sessionId)!) : undefined;
  return db.transaction(() => {
    let updated = false;
    const updateReq = db.prepare('UPDATE requests SET event = ? WHERE id = ?');
    for (const row of db.prepare(`SELECT id, event FROM requests WHERE ${unattributedAntigravitySql()}`).all() as RequestRow[]) {
      const e = JSON.parse(row.event) as Record<string, unknown>;
      const authIndex = accountOf(e.sessionId);
      if (!authIndex) continue;
      const accountKey = typeof e.accountKey === 'string' ? e.accountKey : accountKeyOf?.(authIndex);
      updateReq.run(JSON.stringify({ ...e, authIndex, ...(accountKey ? { accountKey } : {}) }), row.id);
      updated = true;
    }
    const identityRows = db.prepare("SELECT * FROM usage_identities WHERE provider = 'antigravity' AND source = 'client-log' AND json_extract(event, '$.authIndex') IS NULL").all() as IdentityRow[];
    if (relabelIdentities(db, identityRows, (_row, e) => {
      const authIndex = accountOf(e.sessionId);
      return authIndex ? { authIndex } : null;
    })) updated = true;
    if (updated) bumpBucketWatermark();
    return updated;
  }).immediate();
}
