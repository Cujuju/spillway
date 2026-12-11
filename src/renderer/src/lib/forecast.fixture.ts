import type { Credential, CredentialPlan, LimitWindow } from '@shared/types';
import { project } from './forecast';
import { NO_SESSION_VALUES, poolShares } from './poolCapacity';

const H = 3_600_000;
const STEP = 0.25 * H;
const FIVE_H = 5 * H;
const WEEK = 168 * H;
const NOW = Date.parse('2026-10-25T00:00:00Z');
const MAX_5X: CredentialPlan = { tier: 'default_claude_max_5x', label: 'Max 5x', multiplier: 5 };
const PRO: CredentialPlan = { tier: 'default_claude_ai', label: 'Pro', multiplier: 1 };
const iso = (t: number) => new Date(t).toISOString();
const win = (
  key: string, used: number | null, resetIn: number | null, durationMs: number | null,
  patch: Partial<LimitWindow> = {},
): LimitWindow => ({
  key, label: key, usedPercent: used, resetsAt: resetIn === null ? null : iso(NOW + resetIn), status: 'allowed', durationMs,
  scoped: false, resetCadence: null, ...patch,
});
const account = (id: string, windows: LimitWindow[], patch: Partial<Credential> = {}): Credential => ({
  id, name: id, authIndex: id, provider: 'claude', label: id, note: null, email: null, lastUsedAt: null, disabled: false, canRefresh: true,
  status: 'active', statusMessage: null, priority: 0, cooldownUntil: null, observedAt: null, nextPick: false, preferred: false,
  weight: 1, plan: null, resetCredits: null, windows, ...patch,
});
/** Weekly account with an idle 5-hour window: `used` percent, resetting `resetIn` from NOW. */
const weekly = (id: string, used: number, resetIn: number | null, patch: Partial<Credential> = {}) =>
  account(id, [win('five_hour', 10, null, FIVE_H), win('seven_day', used, resetIn, WEEK)], patch);
/** Projects with shares from plans alone (no history): same-plan accounts split the pool evenly. */
const run = (creds: Credential[], key: string, perHour: number, strategy: string, days = 1) =>
  project(creds, key, perHour, NOW, days * 24, strategy, poolShares([], creds, key, NO_SESSION_VALUES));
const at = (p: { points: { t: number; remaining: number }[] }, t: number) => p.points.find((x) => x.t === t)!.remaining;

export { H, STEP, FIVE_H, WEEK, NOW, MAX_5X, PRO, iso, win, account, weekly, run, at };
