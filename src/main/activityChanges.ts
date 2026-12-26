import type { Db } from './activityDb';
import { connectionStatements } from './connectionStatements';

/** Changes kept for readers. One that falls further behind reloads, which is cheaper than re-reading this many rows one by one. */
export const CHANGE_LOG_LIMIT = 4_096;
/** Trimming this many entries at once costs a bulk write far less than trimming each one. */
export const CHANGE_LOG_TRIM = 256;

const OPS = ['INSERT', 'UPDATE', 'DELETE'] as const;
type Op = typeof OPS[number];
const triggerName = (table: string, op: Op) => `activity_changes_${table}_${op.toLowerCase()}`;
const record = (table: string, op: Op, column: string, value: string) => `
CREATE TRIGGER IF NOT EXISTS ${triggerName(table, op)} AFTER ${op} ON ${table}
BEGIN INSERT INTO activity_changes (${column}) VALUES (${op === 'DELETE' ? 'OLD' : 'NEW'}.${value}); END;`;

/**
 * Logs each changed request and total in the transaction that changes it, whichever connection writes.
 * `data_version` tells a reader only that something changed. Neither table's rows ever change key.
 */
export const ACTIVITY_CHANGES_SCHEMA = `
CREATE TABLE IF NOT EXISTS activity_changes (seq INTEGER PRIMARY KEY, request_id INTEGER, total_key TEXT);
${OPS.map((op) => record('requests', op, 'request_id', 'id') + record('activity_totals', op, 'total_key', 'key')).join('')}
CREATE TRIGGER IF NOT EXISTS activity_changes_trim AFTER INSERT ON activity_changes
WHEN NEW.seq % ${CHANGE_LOG_TRIM} = 0 BEGIN DELETE FROM activity_changes WHERE seq <= NEW.seq - ${CHANGE_LOG_LIMIT}; END;
`;

/** Runs a delete of most rows without logging each one. Readers find a gap in the log and reload. Call in a transaction. */
export function unloggedDelete(db: Db, work: () => void): void {
  for (const table of ['requests', 'activity_totals']) db.exec(`DROP TRIGGER IF EXISTS ${triggerName(table, 'DELETE')}`);
  work();
  const { seq } = db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM activity_changes').get() as { seq: number };
  db.exec('DELETE FROM activity_changes');
  db.prepare('INSERT INTO activity_changes (seq) VALUES (?)').run(seq + 2);
  db.exec(ACTIVITY_CHANGES_SCHEMA);
}

const statementsFor = connectionStatements({
  last: 'SELECT coalesce(max(seq), 0) AS seq FROM activity_changes',
  // Reading from the cursor's own row proves nothing after it was trimmed.
  requests: 'SELECT seq, request_id AS value FROM activity_changes WHERE seq >= ? ORDER BY seq',
  totals: 'SELECT seq, total_key AS value FROM activity_changes WHERE seq >= ? ORDER BY seq',
});

/** One cache's place in the change log. Read it in the transaction that reads the changed rows. */
export class ChangeCursor<T extends number | string> {
  private seq = 0;
  constructor(private readonly kind: T extends number ? 'requests' : 'totals') {}

  /** Starts after every change so far; call before loading everything. */
  reset(db: Db): void { this.seq = (statementsFor(db).last.get() as { seq: number }).seq; }

  /** Distinct keys changed since the last call, or null when the log no longer reaches back that far. */
  take(db: Db): T[] | null {
    const rows = statementsFor(db)[this.kind].all(this.seq) as { seq: number; value: T | null }[];
    if (this.seq === 0 ? rows.length > 0 && rows[0]!.seq !== 1 : rows[0]?.seq !== this.seq) return null;
    const changed = new Set<T>();
    for (const { seq, value } of rows) if (seq > this.seq && value !== null) changed.add(value);
    this.seq = rows.at(-1)?.seq ?? this.seq;
    return [...changed];
  }
}
