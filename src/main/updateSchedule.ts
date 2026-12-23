import { MINUTES_PER_HOUR } from '@shared/windowStartSettings';

/** Next local occurrence strictly after now, including daylight saving changes. */
export function nextInstallAt(minute: number, now: Date): number {
  const next = new Date(now);
  next.setHours(Math.floor(minute / MINUTES_PER_HOUR), minute % MINUTES_PER_HOUR, 0, 0);
  if (next.getTime() <= now.getTime()) {
    next.setDate(next.getDate() + 1);
    next.setHours(Math.floor(minute / MINUTES_PER_HOUR), minute % MINUTES_PER_HOUR, 0, 0);
  }
  return next.getTime();
}
