import { createEffect, createMemo, createResource, createSignal, onCleanup, type Accessor } from 'solid-js';
import { isSubscriptionLogin, monthToDateByAuth, planValueReport, type PlanValueReport } from '@shared/planValue';
import { now, settings, snapshot } from '../store';
import { createActivityReload } from './activityReload';

const failed = (what: string) => (err: unknown) => {
  console.error(`[activity] plans ${what} failed:`, err);
  return null;
};

export function createPlansReport(active: Accessor<boolean>): Accessor<PlanValueReport | null | undefined> {
  const fetchedAt = createMemo(() => snapshot()?.fetchedAt);
  const [resets, setResets] = createSignal(0);
  const [revision, setRevision] = createSignal(0);
  // Window estimates change only with a new quota reading; month-to-date spend changes with every request.
  const [windows] = createResource(
    () => active() ? { fetchedAt: fetchedAt(), resets: resets() } : false,
    () => window.api.activityPlanMeasurements().catch(failed('windows')),
  );
  const [totals] = createResource(
    () => active() ? { revision: revision(), resets: resets() } : false,
    () => window.api.activityTotals().catch(failed('totals')),
  );

  const reload = createActivityReload(() => setRevision((value) => value + 1));
  createEffect(() => {
    if (!active()) return;
    onCleanup(window.api.onActivity(reload.schedule));
    onCleanup(window.api.onActivityReset(() => { reload.cancel(); setResets((value) => value + 1); }));
    onCleanup(reload.cancel);
  });

  return createMemo(() => {
    const measurements = windows.latest, dayTotals = totals.latest;
    if (measurements === null || dayTotals === null) return null;
    if (!measurements || !dayTotals) return undefined;
    const accounts = (snapshot()?.credentials ?? []).filter(isSubscriptionLogin).map((c) => ({
      id: c.id, authIndex: c.authIndex, provider: c.provider, label: c.label, plan: c.plan,
    }));
    const currentTime = now();
    return planValueReport({
      summaries: measurements.summaries,
      source: measurements.source,
      accounts,
      spendByAuth: monthToDateByAuth([...dayTotals, ...measurements.remoteSpend], currentTime),
      overrides: settings().activity.planPrices,
      now: currentTime,
    });
  });
}
