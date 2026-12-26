import { createResource, createSignal, onCleanup, type Accessor } from 'solid-js';
import type { ActivityScope } from '@shared/activityScope';
import type { DriftQuery, DriftReport } from '@shared/drift';
import { createReportQuery } from './reportRefresh';

interface Loaded { report: DriftReport | undefined; error: string | null }
export interface DriftReportState {
  report: Accessor<DriftReport | undefined>;
  error: Accessor<string | null>;
  /** The latest query's own answer: undefined until loaded, null on failure. */
  outcome: Accessor<DriftReport | null | undefined>;
  pending: Accessor<boolean>;
}

/** Activity → Drift report. A failed refresh keeps the last report beside its error. */
export function createDriftReport(active: Accessor<boolean>, scope: Accessor<ActivityScope>, days: Accessor<{ from: string; to: string }>): DriftReportState {
  const [resets, setResets] = createSignal(0);
  onCleanup(window.api.onActivityReset(() => setResets((n) => n + 1)));
  // A reset changes stored history, so it reads at once instead of at the live traffic pace.
  const query = createReportQuery(active, () => (resets(), { ...days(), scope: scope() }), (q) => q);
  const [result] = createResource<Loaded, DriftQuery>(query, (q, { value }) => window.api.driftQuery(q)
    .then((report) => ({ report, error: null }))
    .catch((err: unknown) => ({ report: value?.report, error: err instanceof Error ? err.message : String(err) })));
  const report = () => result.latest?.report, error = () => result.latest?.error ?? null;
  return { report, error, outcome: () => (error() === null ? report() : null), pending: () => result.loading };
}
