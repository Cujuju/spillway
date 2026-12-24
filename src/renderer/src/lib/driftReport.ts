import { createResource, type Accessor } from 'solid-js';
import type { ActivityScope } from '@shared/activityScope';
import type { DriftQuery, DriftReport } from '@shared/drift';
import { createReportQuery } from './reportRefresh';

interface Loaded { report: DriftReport | undefined; error: string | null }
export interface DriftReportState { report: Accessor<DriftReport | undefined>; error: Accessor<string | null>; pending: Accessor<boolean> }

/** Activity → Drift report. A failed refresh keeps the last report beside its error. */
export function createDriftReport(active: Accessor<boolean>, scope: Accessor<ActivityScope>, days: Accessor<{ from: string; to: string }>): DriftReportState {
  const query = createReportQuery(active, () => ({ ...days(), scope: scope() }), (q) => q);
  const [result] = createResource<Loaded, DriftQuery>(query, (q, { value }) => window.api.driftQuery(q)
    .then((report) => ({ report, error: null }))
    .catch((err: unknown) => ({ report: value?.report, error: err instanceof Error ? err.message : String(err) })));
  return { report: () => result.latest?.report, error: () => result.latest?.error ?? null, pending: () => result.loading };
}
