import { describe, expect, it } from 'vitest';
import { nextInstallAt } from './updateSchedule';

describe('nextInstallAt', () => {
  const minute = 3 * 60;

  it('uses today when the minute is ahead', () => {
    expect(nextInstallAt(minute, new Date(2026, 10, 6, 2, 59))).toBe(new Date(2026, 10, 6, 3).getTime());
  });

  it('uses tomorrow when the minute has passed', () => {
    expect(nextInstallAt(minute, new Date(2026, 10, 6, 3, 1))).toBe(new Date(2026, 10, 7, 3).getTime());
  });

  it('uses tomorrow at exactly the minute', () => {
    expect(nextInstallAt(minute, new Date(2026, 10, 6, 3))).toBe(new Date(2026, 10, 7, 3).getTime());
  });
});
