import { createEffect, createMemo, createSignal, on, onCleanup, untrack, type Accessor } from 'solid-js';
import { isSubscriptionLogin, monthToDateByAuth, planValueReport, type PlanMeasurements, type PlanValueReport } from '@shared/planValue';
import type { ActivityDayTotal } from '@shared/types';
import { HISTORY_SAMPLE_SPACING_MS, windowObservationMs } from '@shared/usageWindows';
import { now, settings, snapshot } from '../store';
import { createActivityReload } from './activityReload';

export interface PlansReportState {
  report: Accessor<PlanValueReport | null | undefined>;
  remotePending: Accessor<boolean>;
  /** Either read is under way, refreshes included. */
  pending: Accessor<boolean>;
  retry: () => void;
}

/** The report from its two reads, with the current accounts, prices and time. */
export function buildPlansReport(measurements: PlanMeasurements, totals: ActivityDayTotal[]): PlanValueReport {
  const accounts = (snapshot()?.credentials ?? []).filter(isSubscriptionLogin).map((c) => ({
    id: c.id, authIndex: c.authIndex, provider: c.provider, label: c.label, plan: c.plan,
  }));
  const currentTime = now();
  return planValueReport({
    summaries: measurements.summaries,
    source: measurements.source,
    unmatched: measurements.unmatched,
    sourceLabels: measurements.sourceLabels,
    accounts,
    spendByAuth: monthToDateByAuth([...totals, ...measurements.remoteSpend], currentTime),
    overrides: settings().activity.planPrices,
    now: currentTime,
  });
}

const isHidden = () => typeof document !== 'undefined' && document.hidden;

export function createPlansReport(active: Accessor<boolean>): PlansReportState {
  // Match history observations without treating a proxy poll as a provider reading.
  const quotaKey = createMemo(() => JSON.stringify(snapshot()?.credentials.map((c) => [
    c.id, c.authIndex, c.provider, c.plan?.label, c.disabled, Boolean(c.apiKey), c.email,
    c.windows.map((w) => [
      w.key, w.durationMs, w.scoped, w.usedPercent, w.resetsAt,
      w.usedPercent === null ? null : windowObservationMs(c, w),
    ]),
  ])));
  const aliasesKey = createMemo(() => JSON.stringify(settings().activity.planAccountAliases));
  const [measurements, setMeasurements] = createSignal<PlanMeasurements | null | undefined>(undefined);
  const [totals, setTotals] = createSignal<ActivityDayTotal[] | null | undefined>(undefined);
  const [remotePending, setRemotePending] = createSignal(false);
  const [measuring, setMeasuring] = createSignal(false), [totalling, setTotalling] = createSignal(false);

  let disposed = false;
  let measurementsInFlight = false;
  let measurementsDirty = false;
  let measurementsGen = 0;
  let totalsInFlight = false;
  let totalsDirty = false;
  let totalsGen = 0;

  onCleanup(() => {
    disposed = true;
    measurementsGen += 1;
    totalsGen += 1;
  });

  async function loadMeasurements(forceRefresh: boolean): Promise<void> {
    if (disposed || !untrack(active)) return;
    if (isHidden()) {
      measurementsDirty = true;
      return;
    }
    if (measurementsInFlight && !forceRefresh) {
      measurementsDirty = true;
      return;
    }
    const gen = ++measurementsGen;
    measurementsInFlight = true;
    setMeasuring(true);
    measurementsDirty = false;
    try {
      const cold = untrack(measurements) == null;
      if (forceRefresh) {
        if (cold) setMeasurements(undefined);
        else setRemotePending(true);
        const result = await window.api.activityPlanMeasurements('refresh');
        if (disposed || gen !== measurementsGen) return;
        setMeasurements(result);
        setRemotePending(false);
        return;
      }
      if (cold) {
        const fast = await window.api.activityPlanMeasurements('fast');
        if (disposed || gen !== measurementsGen) return;
        setMeasurements(fast);
        setRemotePending(Boolean(fast.remotePending));
        if (!fast.remotePending) return;
        if (!untrack(active) || isHidden()) {
          measurementsDirty = true;
          return;
        }
        const full = await window.api.activityPlanMeasurements('full');
        if (disposed || gen !== measurementsGen) return;
        setMeasurements(full);
        setRemotePending(false);
        return;
      }
      const full = await window.api.activityPlanMeasurements('full');
      if (disposed || gen !== measurementsGen) return;
      setMeasurements(full);
      setRemotePending(false);
    } catch (err) {
      if (disposed || gen !== measurementsGen) return;
      console.error('[activity] plans windows failed:', err);
      setRemotePending(false);
      setMeasurements(null);
    } finally {
      if (gen === measurementsGen) {
        measurementsInFlight = false;
        if (!disposed && measurementsDirty && untrack(active) && !isHidden()) {
          void loadMeasurements(false);
        } else setMeasuring(false);
      }
    }
  }

  async function loadTotals(force = false): Promise<void> {
    if (disposed || !untrack(active)) return;
    if (isHidden()) {
      totalsDirty = true;
      return;
    }
    if (totalsInFlight && !force) {
      totalsDirty = true;
      return;
    }
    const gen = ++totalsGen;
    totalsInFlight = true;
    setTotalling(true);
    totalsDirty = false;
    try {
      const result = await window.api.activityTotals();
      if (disposed || gen !== totalsGen) return;
      setTotals(result);
    } catch (err) {
      if (disposed || gen !== totalsGen) return;
      console.error('[activity] plans totals failed:', err);
      setTotals(null);
    } finally {
      if (gen === totalsGen) {
        totalsInFlight = false;
        if (!disposed && totalsDirty && untrack(active) && !isHidden()) {
          void loadTotals();
        } else setTotalling(false);
      }
    }
  }

  const reloadTotals = createActivityReload(() => { void loadTotals(); });

  createEffect(() => {
    if (!active()) {
      reloadTotals.cancel();
      return;
    }
    const onVisibility = () => {
      if (isHidden()) return;
      if (measurementsDirty) void loadMeasurements(false);
      if (totalsDirty) void loadTotals();
    };
    const doc = typeof document === 'undefined' ? undefined : document;
    doc?.addEventListener('visibilitychange', onVisibility);
    onCleanup(() => doc?.removeEventListener('visibilitychange', onVisibility));
    onCleanup(window.api.onActivity(reloadTotals.schedule, 'notify'));
    onCleanup(window.api.onActivityReset(() => {
      reloadTotals.cancel();
      void loadMeasurements(false);
      void loadTotals();
    }));
    onCleanup(reloadTotals.cancel);
    void loadMeasurements(false);
    void loadTotals();
  });

  // Refresh window estimates when a new quota reading or manual account alias lands, without discarding an in-flight load.
  createEffect(on([quotaKey, aliasesKey], () => {
    if (active()) void loadMeasurements(false);
  }, { defer: true }));

  // ClickHouse can receive activity without a local reading. Match its Plans cache lifetime.
  createEffect(() => {
    if (!active()) return;
    const current = measurements();
    if (!current || current.source === 'off') return;
    const timer = setTimeout(() => { void loadMeasurements(false); }, HISTORY_SAMPLE_SPACING_MS);
    onCleanup(() => clearTimeout(timer));
  });

  // A failed read must be able to recover even if the next poll repeats the same quota.
  createEffect(on(() => snapshot()?.fetchedAt, () => {
    const current = measurements();
    if (!measurementsInFlight && (current === null || current?.source === 'unavailable')) {
      void loadMeasurements(false);
    }
  }, { defer: true }));

  const report = createMemo(() => {
    const current = measurements(), dayTotals = totals();
    if (current === null || dayTotals === null) return null;
    if (!current || !dayTotals) return undefined;
    return buildPlansReport(current, dayTotals);
  });

  const retry = () => {
    void loadMeasurements(true);
    if (untrack(totals) == null) void loadTotals(true);
  };

  return { report, remotePending, pending: () => measuring() || totalling(), retry };
}
