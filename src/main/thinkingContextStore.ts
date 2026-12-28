import type { ContextCaseSummary, ContextCriteria, ContextMessage, TestPlan } from '@shared/thinkingTest';
import type { Db } from './activityDb';
import type { PreparedTest, TestSample } from './thinkingTestPlan';

// Bound pinned content separately from expiring captured bodies. Never silently evict a revision.
const MAX_PINNED_BYTES = 32 * 1024 * 1024;
const MAX_REVISIONS = 100;
export interface ContextSnapshot {
  version: 1;
  plan: Pick<TestPlan, 'source' | 'setting' | 'alternatives'>;
  samples: (Pick<TestSample, 'turnAt' | 'traceId' | 'kind' | 'prompt' | 'outputTokens'> & { messages: ContextMessage[] })[];
  checks: ContextCriteria[];
}

export function snapshotContext({ plan, samples }: PreparedTest): ContextSnapshot {
  return {
    version: 1, plan: { source: plan.source, setting: plan.setting, alternatives: plan.alternatives },
    samples: samples.map(({ turnAt, traceId, kind, prompt, outputTokens, context }) =>
      ({ turnAt, traceId, kind, prompt, outputTokens, messages: context!.messages })),
    checks: plan.checks!,
  };
}

export function saveContext(db: Db, id: string, operation: string, snapshot: ContextSnapshot) {
  const json = JSON.stringify(snapshot);
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM thinking_context_cases WHERE operation=?').get(operation)) return;
    const usage = db.prepare('SELECT count(*) AS n, coalesce(sum(length(CAST(snapshot AS BLOB))),0) AS bytes FROM thinking_context_cases').get() as { n: number; bytes: number };
    if (usage.n >= MAX_REVISIONS || usage.bytes + Buffer.byteLength(json) > MAX_PINNED_BYTES) {
      throw new Error('Saved comparison limit reached. Delete a saved case or run without saving.');
    }
    db.prepare(`INSERT INTO thinking_context_cases (id, revision, operation, created_at, snapshot)
      SELECT ?, coalesce(max(revision),0)+1, ?, ?, ? FROM thinking_context_cases WHERE id=?`).run(id, operation, new Date().toISOString(), json, id);
  })();
}

export function listContexts(db: Db): ContextCaseSummary[] {
  const rows = db.prepare(`SELECT id, revision, created_at AS createdAt, json_extract(snapshot,'$.plan.setting') AS setting,
    json_array_length(snapshot,'$.samples') AS count FROM thinking_context_cases ORDER BY created_at DESC, revision DESC`).all() as
    (Omit<ContextCaseSummary, 'setting'> & { setting: string })[];
  return rows.map(row => ({ ...row, setting: JSON.parse(row.setting) }));
}

export function loadContext(db: Db, id: string, revision: number): ContextSnapshot {
  const row = db.prepare('SELECT snapshot FROM thinking_context_cases WHERE id=? AND revision=?').get(id, revision) as { snapshot: string } | undefined;
  if (!row) throw new Error('Saved comparison unavailable');
  const snapshot: ContextSnapshot = JSON.parse(row.snapshot);
  if (snapshot.version !== 1) throw new Error('Unsupported saved comparison version');
  return snapshot;
}
