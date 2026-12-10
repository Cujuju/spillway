import { createEffect, createMemo, createResource, createSignal, onCleanup, type Accessor } from 'solid-js';
import { isSubscriptionLogin, monthToDateByAuth, planValueReport, type PlanValueReport } from '@shared/planValue';
import { now, settings, snapshot } from '../store';
import { createActivityReload } from './activityReload';

export function createPlansReport(active: Accessor<boolean>): Accessor<PlanValueReport | null | undefined> {
  const fetchedAt = createMemo(() => snapshot()?.fetchedAt);
  const [revision, setRevision] = createSignal(0);
  const [data] = createResource(
    () => active() ? { fetchedAt: fetchedAt(), revision: revision() } : false,
    () => Promise.all([window.api.activityPlanWindows(), window.api.activityTotals()]).catch((err: unknown) => {
      console.error('[activity] plans report failed:', err);
      return null;
    }),
  );

  const reload = createActivityReload(() => setRevision((value) => value + 1));
  createEffect(() => {
    if (!active()) return;
    onCleanup(window.api.onActivity(reload.schedule));
    onCleanup(window.api.onActivityReset(reload.refresh));
    onCleanup(reload.cancel);
  });

  return createMemo(() => {
    const result = data.latest;
    if (!result) return result;
    const [summaries, totals] = result;
    const accounts = (snapshot()?.credentials ?? []).filter(isSubscriptionLogin).map((c) => ({
      id: c.id, authIndex: c.authIndex, provider: c.provider, label: c.label, plan: c.plan,
    }));
    const currentTime = now();
    return planValueReport({
      summaries,
      accounts,
      spendByAuth: monthToDateByAuth(totals, currentTime),
      overrides: settings().activity.planPrices,
      now: currentTime,
    });
  });
}
