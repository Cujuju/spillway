import { createEffect, createSignal, on, onCleanup, type Accessor } from 'solid-js';
import type { ActivityScope } from '@shared/activityScope';
import type { RateLimitHealthReport } from '@shared/rateLimitHealth';

export const HEALTH_REFRESH_MS = 5_000;
const EXPIRY_GRACE_MS = 1_000;

/** Recent model health for `scope`, polled only while `active` and the window is visible. */
export function createHealthReport(active: Accessor<boolean>, scope: Accessor<ActivityScope>): Accessor<RateLimitHealthReport | null | undefined> {
  const [report, setReport] = createSignal<RateLimitHealthReport | null>();
  const paused = () => document.hidden || !active();
  createEffect(on(scope, (currentScope) => {
    setReport(undefined);

    let revision = 0;
    let lastFetch: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => { clearTimeout(timer); timer = undefined; clearTimeout(expiryTimer); };
    const refresh = () => {
      clearTimeout(expiryTimer);
      if (paused() || timer !== undefined) return;
      const remaining = lastFetch === undefined ? 0 : lastFetch + HEALTH_REFRESH_MS - Date.now();
      if (remaining > 0) {
        timer = setTimeout(() => { timer = undefined; refresh(); }, remaining);
        return;
      }
      lastFetch = Date.now();
      const request = ++revision;
      void window.api.activityHealth(currentScope).catch((err: unknown) => {
        console.error('[activity] Health report read failed:', err);
        return null;
      }).then((value) => {
        if (request !== revision) return;
        const expiryMs = value?.nextExpiryAt ? Date.parse(value.nextExpiryAt) : NaN;
        if (!paused() && Number.isFinite(expiryMs)) {
          const delay = Math.max(0, expiryMs - Date.now()) + EXPIRY_GRACE_MS;
          expiryTimer = setTimeout(refresh, delay);
        }
        setReport(value);
      });
    };
    const visibilityChanged = () => {
      if (paused()) cancel();
      else refresh();
    };
    onCleanup(window.api.onActivity(refresh, 'notify'));
    onCleanup(window.api.onActivityReset(refresh));
    document.addEventListener('visibilitychange', visibilityChanged);
    onCleanup(() => {
      revision++;
      cancel();
      document.removeEventListener('visibilitychange', visibilityChanged);
    });
    createEffect(on(active, visibilityChanged));
  }));
  return report;
}
