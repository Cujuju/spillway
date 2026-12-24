import { createEffect, createSignal, on, onCleanup, type Accessor } from 'solid-js';
import type { ActivityDayTotal } from '@shared/types';
import { createActivityReload } from './activityReload';

/** Every daily total, kept current while `active` and caught up when it next is. Undefined until loaded. */
export function createTotalsReport(active: Accessor<boolean>): Accessor<ActivityDayTotal[] | undefined> {
  const [totals, setTotals] = createSignal<ActivityDayTotal[]>();
  let outdated = true;
  const reload = createActivityReload(() => {
    outdated = false;
    window.api.activityTotals().then(setTotals).catch((err: unknown) => {
      outdated = true;
      console.error('[activity] totals failed:', err);
    });
  });
  createEffect(on(active, (isActive) => {
    if (!isActive) reload.cancel();
    else if (outdated) reload.refresh();
  }));
  onCleanup(window.api.onActivityReset(() => { outdated = true; if (active()) reload.refresh(); }));
  onCleanup(window.api.onActivity(() => { outdated = true; if (active()) reload.schedule(); }));
  onCleanup(reload.cancel);
  return totals;
}
