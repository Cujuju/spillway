import { bucketKey } from '@shared/activityCounts';
import type { DesktopApi } from '@shared/ipc';
import type { ActivityBucket, ActivityBucketDelta } from '@shared/types';
import { batch, createComputed, createRoot, createSignal, untrack, type Accessor } from 'solid-js';
import { NO_SESSION_VALUES, sessionValues as toSessionValues, type SessionValues } from './lib/poolCapacity';
import { localHourStart } from './lib/rhythmProfile';

export function createActivityBucketStore(
  api: Pick<DesktopApi, 'activityBucketSnapshot' | 'activityPlanWindows' | 'onActivityReset' | 'onActivityBuckets'>,
  page: Accessor<string>,
  isDocumentHidden: () => boolean,
) {
  /** Hourly activity for the Activity overview. */
  const [activityBuckets, setActivityBuckets] = createSignal<ActivityBucket[]>([]);
  const [activityBucketStatus, setActivityBucketStatus] = createSignal<'loading' | 'ready' | 'unavailable'>('loading');
  const [liveActivityVersion, setLiveActivityVersion] = createSignal(0);
  /** Fixed forecast evidence, independent of the Activity page's chosen range. */
  const [forecastBuckets, setForecastBuckets] = createSignal<ActivityBucket[]>([]);
  /** Each account window's API dollars per full window, as Activity → Plans estimates it; refreshed with `forecastBuckets`. */
  const [sessionValues, setSessionValues] = createSignal<SessionValues>(NO_SESSION_VALUES);

  /** The account lists read recent history; they have always had 31 local days. */
  const MIN_ACTIVITY_DAYS = 31;
  /** Local days of activity held; null holds all. The Activity page widens it to its time frame. */
  const [activityDays, setActivityDays] = createSignal<number | null>(MIN_ACTIVITY_DAYS);
  /** Bounds buffered deltas during a slow snapshot; overflow falls back to a clean resync. */
  const MAX_PENDING_BUCKET_DELTAS = 256;
  /** Bounded backoff when an active bucket snapshot fails. */
  const BUCKET_RETRY_INITIAL_MS = 2_000;
  const BUCKET_RETRY_MAX_MS = 30_000;
  const canMergeLiveBuckets = () => bucketSubscribers > 0 && !isDocumentHidden();
  let started = false;
  let bucketSubscribers = 0;
  let activityDirty = true;
  let dirtiedDuringLoad = false;
  let activityWatermark = 0;
  let activityRequest = 0;
  let activityLoading = false;
  let pendingDeltas: ActivityBucketDelta[] = [];
  const bucketIndices = new Map<string, number>();
  let forecastDirty = true;
  let forecastDirtiedDuringLoad = false;
  let lastForecastHour: number | undefined;
  let pendingForecastHour: number | undefined;
  let bucketRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let bucketRetryDelay = 0;

  function clearBucketRetry(): void {
    clearTimeout(bucketRetryTimer);
    bucketRetryTimer = undefined;
  }

  function scheduleBucketRetry(): void {
    if (bucketRetryTimer || activityLoading || isDocumentHidden()) return;
    if (bucketSubscribers === 0 && !forecastDirty) return;
    bucketRetryDelay = bucketRetryDelay ? Math.min(bucketRetryDelay * 2, BUCKET_RETRY_MAX_MS) : BUCKET_RETRY_INITIAL_MS;
    bucketRetryTimer = setTimeout(() => {
      bucketRetryTimer = undefined;
      if (isDocumentHidden() || activityLoading) return;
      if (bucketSubscribers === 0 && !forecastDirty) return;
      loadActivity(forecastDirty || localHourStart(Date.now()) !== lastForecastHour);
    }, bucketRetryDelay);
  }

  function mergeBucketDeltas(held: ActivityBucket[], deltas: ActivityBucketDelta[]): ActivityBucket[] {
    const days = untrack(activityDays);
    const today = new Date();
    const cutoff = days === null ? -Infinity : new Date(today.getFullYear(), today.getMonth(), today.getDate() - days + 1).getTime();
    let next = held;
    for (const delta of deltas) {
      if (delta.watermark <= activityWatermark) continue;
      activityWatermark = delta.watermark;
      for (const bucket of delta.buckets) {
        if (bucket.start < cutoff) continue;
        if (next === held) next = held.slice();
        const key = bucketKey(bucket);
        const index = bucketIndices.get(key) ?? next.length;
        bucketIndices.set(key, index);
        next[index] = bucket;
      }
    }
    return next;
  }

  let sessionValuesRequest = 0;
  let sessionValuesQueued = false;
  /** Loads with each forecast refresh; same-tick requests share one scan, and a failure keeps the previous values. */
  function loadSessionValues(): void {
    if (sessionValuesQueued) return;
    sessionValuesQueued = true;
    queueMicrotask(() => {
      sessionValuesQueued = false;
      const request = ++sessionValuesRequest;
      void api.activityPlanWindows().then((summaries) => {
        if (request === sessionValuesRequest) setSessionValues(toSessionValues(summaries));
      }, (err: unknown) => console.error('[activity] plan windows failed to load:', err));
    });
  }

  const loadActivity = (wantsForecast: boolean, forceHeld = false) => {
    clearBucketRetry();
    const includeHeld = forceHeld || canMergeLiveBuckets();
    const requestHour = localHourStart(Date.now());
    const request = ++activityRequest;
    activityLoading = true;
    // Even an offscreen forced snapshot must detect writes while the read is in flight.
    if (includeHeld && !stopBuckets) listenForBuckets();
    dirtiedDuringLoad = false;
    forecastDirtiedDuringLoad = false;
    pendingDeltas = [];
    forecastDirty ||= wantsForecast;
    const includeForecast = forecastDirty;
    if (includeForecast) {
      pendingForecastHour = requestHour;
      loadSessionValues();
    }
    if (includeHeld) setActivityBucketStatus('loading');
    void api.activityBucketSnapshot(untrack(activityDays), includeHeld, includeForecast).then(({ held, forecast, watermark }) => {
      if (request !== activityRequest) return;
      bucketRetryDelay = 0;
      let nextHeld: ActivityBucket[] | undefined;
      if (includeHeld) {
        activityWatermark = watermark;
        bucketIndices.clear();
        held.forEach((bucket, index) => bucketIndices.set(bucketKey(bucket), index));
        const canReplay = canMergeLiveBuckets();
        if (!canReplay && pendingDeltas.length) dirtiedDuringLoad = true;
        nextHeld = canReplay ? mergeBucketDeltas(held, pendingDeltas) : held;
        activityDirty = dirtiedDuringLoad;
      } else {
        activityDirty = true;
      }
      pendingDeltas = [];
      activityLoading = false;
      batch(() => {
        if (nextHeld) {
          setActivityBuckets(nextHeld);
          setActivityBucketStatus('ready');
        }
        if (includeForecast) {
          forecastDirty = forecastDirtiedDuringLoad;
          if (!forecastDirty) lastForecastHour = requestHour;
          pendingForecastHour = undefined;
          setForecastBuckets(forecast);
        }
      });
      if (activityDirty && canMergeLiveBuckets()) loadActivity(forecastDirty);
    }).catch((err: unknown) => {
      if (request !== activityRequest) return;
      activityLoading = false;
      activityDirty = true;
      pendingDeltas = [];
      pendingForecastHour = undefined;
      if (includeHeld) setActivityBucketStatus('unavailable');
      console.error('[activity] aggregates failed to load:', err);
      scheduleBucketRetry();
    });
  };

  function markBucketsDirty(): void {
    activityDirty = dirtiedDuringLoad = true;
    // One invalidation is enough until the next read or subscription.
    if (!bucketSubscribers) {
      stopBuckets?.();
      stopBuckets = undefined;
    }
  }

  function receiveBucketDelta(delta: ActivityBucketDelta): void {
    if (!canMergeLiveBuckets()) {
      markBucketsDirty();
      return;
    }
    if (activityLoading) {
      if (dirtiedDuringLoad) return;
      if (pendingDeltas.length < MAX_PENDING_BUCKET_DELTAS) pendingDeltas.push(delta);
      else {
        pendingDeltas = [];
        activityDirty = dirtiedDuringLoad = true;
      }
      return;
    }
    if (activityDirty) {
      scheduleBucketRetry();
      return;
    }
    setActivityBuckets((held) => mergeBucketDeltas(held, [delta]));
  }

  let stopBuckets: (() => void) | undefined;
  function listenForBuckets(): void {
    if (!started) return;
    stopBuckets?.();
    if (bucketSubscribers) stopBuckets = api.onActivityBuckets(receiveBucketDelta);
    else if (!activityDirty || activityLoading) stopBuckets = api.onActivityBuckets(markBucketsDirty, 'notify');
    else stopBuckets = undefined;
  }

  function subscribeActivityBuckets(): () => void {
    if (++bucketSubscribers === 1) {
      listenForBuckets();
      if (activityDirty || activityLoading) setActivityBucketStatus('loading');
      queueMicrotask(() => {
        if (bucketSubscribers > 0 && !isDocumentHidden() && activityDirty && !activityLoading) {
          loadActivity(forecastDirty || localHourStart(Date.now()) !== lastForecastHour);
        }
      });
    }
    return () => {
      bucketSubscribers--;
      if (bucketSubscribers === 0) {
        listenForBuckets();
        if (!forecastDirty) clearBucketRetry();
      }
    };
  }

  /** Holds at least `days` local days of activity (null: all), reloading when that widens or narrows. */
  function holdActivityDays(days: number | null): void {
    const next = days === null ? null : Math.max(MIN_ACTIVITY_DAYS, days);
    if (next === activityDays()) return;
    setActivityDays(next);
    loadActivity(true, true);
  }

  // Resets while unsubscribed defer forecast refreshes until returning to dashboard, reveal, or hourly rollover.
  createRoot(() => createComputed(() => {
    if (page() === 'dashboard' && started && !isDocumentHidden() && forecastDirty && !activityLoading) {
      loadActivity(true);
    }
  }));

  const reload = () => loadActivity(true);

  /** Stored activity changed in ways no delta describes. */
  function reset(): void {
    setLiveActivityVersion((version) => version + 1);
    if (!canMergeLiveBuckets()) {
      activityDirty = dirtiedDuringLoad = forecastDirty = forecastDirtiedDuringLoad = true;
      return;
    }
    reload();
  }

  function start(): void {
    started = true;
    stopBuckets?.();
    stopBuckets = undefined;
    reload();
    api.onActivityReset(reset);
  }

  function reveal(): void {
    const wantsForecast = forecastDirty || localHourStart(Date.now()) !== lastForecastHour;
    if ((activityDirty && canMergeLiveBuckets()) || wantsForecast) loadActivity(wantsForecast);
  }

  function tick(now: number): void {
    const hour = localHourStart(now);
    if (hour !== lastForecastHour && hour !== pendingForecastHour) reload();
  }

  return {
    activityBuckets, setActivityBuckets, activityBucketStatus, liveActivityVersion, setLiveActivityVersion,
    forecastBuckets, setForecastBuckets, sessionValues, refreshSessionValues: loadSessionValues,
    holdActivityDays, subscribeActivityBuckets, start, reload, reset, reveal, tick, hide: clearBucketRetry,
  };
}
