import { createEffect, on, type Accessor } from 'solid-js';
import type { Credential, LimitWindow, ResetCreditGrant, ResetCreditOutcome } from '@shared/types';

export type GrantScope = ResetCreditGrant['scope'];

/** Display order: narrow model grants first, then general, unknown last. */
const scopeRank = (scope: GrantScope): number => (scope === 'unknown' ? 2 : scope === 'general' ? 1 : 0);

const capitalized = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** Mid-sentence name; model names are proper nouns. */
export const scopeName = (scope: GrantScope): string => (scope === 'general' || scope === 'unknown' ? scope : capitalized(scope));

export const scopeNoun = (scope: GrantScope): string => `${scopeName(scope)} reset`;

export const scopeTitle = (scope: GrantScope): string => `${scope === 'unknown' ? 'Unrecognized' : capitalized(scope)} resets`;

/**
 * How an account's credits can be spent. `grants`: per-scope Claude grants. `untyped`: Claude
 * credits without grant detail, never spendable. `credits`: Codex, spent by provider default.
 */
export type ResetMode = 'grants' | 'untyped' | 'credits';

export function resetMode(c: Pick<Credential, 'provider' | 'resetCredits'>): ResetMode {
  if (c.resetCredits?.grants?.length) return 'grants';
  return c.provider === 'claude' ? 'untyped' : 'credits';
}

/** True when the account holds any reset credit or grant worth showing. */
export const hasResetCredits = (c: Pick<Credential, 'resetCredits'>): boolean =>
  (c.resetCredits?.available ?? 0) > 0 || (c.resetCredits?.grants ?? []).some((g) => g.available > 0);

/** Tooltip note while an applied reset awaits a usage re-read; the main process refuses spends until then. */
export const AWAITING_REFRESH_NOTE = 'Reset applied, but usage was not re-read yet. Unlocks after the next usage lookup.';

/** True while every hold on the account stays locked. */
export const isAwaitingRefresh = (c: Pick<Credential, 'resetCredits'>): boolean => c.resetCredits?.awaitingRefresh === true;

/** Usable now: known scope, applicable, not blocked, and not past a known expiry. Unknown scope is never redeemable. */
export const isGrantUsable = (g: ResetCreditGrant, at: number): boolean =>
  g.scope !== 'unknown' && g.applicable > 0 && g.unavailableReason === null && (g.expiresAt === null || Date.parse(g.expiresAt) > at);

/** Earliest known expiry first, never-expiring last, then by ID so the choice is deterministic. */
function spendOrder(a: ResetCreditGrant, b: ResetCreditGrant): number {
  const ea = a.expiresAt === null ? Infinity : Date.parse(a.expiresAt);
  const eb = b.expiresAt === null ? Infinity : Date.parse(b.expiresAt);
  return ea !== eb ? ea - eb : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export interface GrantGroup {
  scope: GrantScope;
  available: number;
  applicable: number;
  grants: ResetCreditGrant[];
  /** The grant a hold on this group spends; null when none is usable. Never another scope's. */
  target: ResetCreditGrant | null;
  /** Known expiries still ahead, soonest first. */
  expiries: string[];
}

/** Held grants grouped by scope, each with its own total and spend target. */
export function groupGrants(grants: readonly ResetCreditGrant[], at: number): GrantGroup[] {
  const scopes = [...new Set(grants.map((g) => g.scope))].toSorted((a, b) => scopeRank(a) - scopeRank(b) || a.localeCompare(b));
  return scopes.flatMap((scope) => {
    const held = grants.filter((g) => g.scope === scope && g.available > 0).toSorted(spendOrder);
    if (!held.length) return [];
    const usable = held.filter((g) => isGrantUsable(g, at));
    return [{
      scope,
      available: held.reduce((n, g) => n + g.available, 0),
      applicable: usable.reduce((n, g) => n + g.applicable, 0),
      grants: held,
      target: usable[0] ?? null,
      expiries: held.flatMap((g) => (g.expiresAt && Date.parse(g.expiresAt) > at ? [g.expiresAt] : [])).toSorted((a, b) => Date.parse(a) - Date.parse(b)),
    }];
  });
}

/** What clearing each known provider limit gives back. `seven_day_overage_included` is the Fable weekly allowance. */
const RESTORED_USAGE: Record<string, string> = {
  five_hour: '5-hour usage',
  seven_day: 'weekly usage',
  seven_day_overage_included: 'Fable weekly usage',
  seven_day_oauth_apps: 'connected apps weekly usage',
  seven_day_cowork: 'Cowork weekly usage',
};

/** The usage a grant restores, in plain words; an unrecognized key falls back to the account's window label. */
export const restoresText = (clears: readonly string[], windows: readonly Pick<LimitWindow, 'key' | 'label'>[]): string =>
  clears.map((k) => RESTORED_USAGE[k] ?? windows.find((w) => w.key === k)?.label ?? k).join(', ');

/** Why a group cannot be spent, for its tooltip. */
export function unusableNote(group: GrantGroup, at: number): string {
  if (group.scope === 'unknown') return 'Unrecognized reset type, so it cannot be used here.';
  const reason = group.grants.find((g) => g.unavailableReason)?.unavailableReason;
  if (reason) return reason;
  if (group.grants.every((g) => g.expiresAt !== null && Date.parse(g.expiresAt) <= at)) return 'Expired.';
  return 'Not currently redeemable.';
}

/** Outcome text; `scope` is the spent grant's scope, absent for Codex's provider-default credit. */
export function outcomeText(outcome: ResetCreditOutcome, account: string, scope?: GrantScope): string {
  const noun = scope ? scopeNoun(scope) : null;
  switch (outcome) {
    case 'reset':
      return noun ? `${capitalized(noun)} applied to ${account}; its limits were re-read.` : `Reset applied to ${account}; its limits were re-read.`;
    case 'nothing_to_reset':
      return `${account} has no limit to clear, so no credit was spent.`;
    case 'no_credit':
      return noun ? `That ${noun} is no longer usable on ${account}; nothing was spent.` : `${account} holds no usable reset credit.`;
    case 'already_redeemed':
      return `That ${noun ?? 'reset'} for ${account} was already redeemed.`;
  }
}

/** Binds a hold to its starting target. A mid-hold target change cancels it; `take` yields the bound ID only while still the target. */
export function createHoldBinding(target: Accessor<string | null>, cancel: () => void) {
  let bound: string | null = null;
  createEffect(on(target, (id) => {
    if (bound !== null && id !== bound) {
      bound = null;
      cancel();
    }
  }, { defer: true }));
  return {
    bind: () => { bound = target(); },
    release: () => { bound = null; },
    take: (): string | null => {
      const id = bound;
      bound = null;
      return id !== null && id === target() ? id : null;
    },
  };
}
