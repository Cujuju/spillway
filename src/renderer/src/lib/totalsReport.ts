import { createEffect, createSignal, on, onCleanup, type Accessor } from 'solid-js';
import type { ActivityDayTotal } from '@shared/types';
import { createActivityReload } from './activityReload';

/** Every daily total, kept current while `active` and caught up when it next is. `report` is undefined until loaded. */
export function createTotalsReport(active: Accessor<boolean>): { report: Accessor<ActivityDayTotal[] | undefined>; pending: Accessor<boolean> } {
  const [totals, setTotals] = createSignal<ActivityDayTotal[]>(), [reads, setReads] = createSignal(0);
  let outdated = true;
  const reload = createActivityReload(() => {
    outdated = false;
    setReads((n) => n + 1);
    window.api.activityTotals().then(setTotals).catch((err: unknown) => {
      outdated = true;
      console.error('[activity] totals failed:', err);
    }).finally(() => setReads((n) => n - 1));
  });
  createEffect(on(active, (isActive) => {
    if (!isActive) reload.cancel();
    else if (outdated) reload.refresh();
  }));
  onCleanup(window.api.onActivityReset(() => { outdated = true; if (active()) reload.refresh(); }));
  onCleanup(window.api.onActivity(() => { outdated = true; if (active()) reload.schedule(); }, 'notify'));
  onCleanup(reload.cancel);
  return { report: totals, pending: () => reads() > 0 };
}
