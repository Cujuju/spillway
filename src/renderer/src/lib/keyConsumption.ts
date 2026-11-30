import { createMemo, onCleanup } from 'solid-js';
import { inScope, type ActivityScope } from '@shared/activityScope';
import type { ActivityBucket } from '@shared/types';
import { activityBuckets, holdActivityDays, now, subscribeActivityBuckets } from '../store';
import { dayText, floorTo, shiftDay } from './activityRange';
import { series, type SeriesPoint } from './activityStats';

export const KEY_CONSUMPTION_DAYS = 7;

export function keyConsumptionSeries(rows: ActivityBucket[], authIndex: string, throughHour: number): SeriesPoint[] {
  const today = dayText(throughHour);
  // Resolve each local midnight independently across timezone transitions.
  const starts = Array.from({ length: KEY_CONSUMPTION_DAYS }, (_, i) =>
    Date.parse(`${shiftDay(today, i + 1 - KEY_CONSUMPTION_DAYS)}T00:00:00`));
  const scope: ActivityScope = { source: 'proxy', accounts: authIndex ? [authIndex] : [], clients: null };
  return series(rows.filter((row) => inScope(scope, row)), starts, throughHour);
}

export function createKeyConsumption(authIndex: () => string): () => SeriesPoint[] {
  onCleanup(subscribeActivityBuckets());
  holdActivityDays(KEY_CONSUMPTION_DAYS);
  const currentHour = createMemo(() => floorTo(now(), 'hour'));
  return createMemo(() => keyConsumptionSeries(activityBuckets(), authIndex(), currentHour()));
}
