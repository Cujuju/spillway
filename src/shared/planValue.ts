import { localDay } from './activityCounts';
import { SUBSCRIPTION_PROVIDERS, planPrice, type PlanPrice } from './planPrices';
import { bestWindowPerAccount, monthlyFromWeekly, type QuotaWindowEstimate, type QuotaWindowSummary } from './quotaValue';
import type { Credential, CredentialPlan } from './types';

/** A subscription login: no API key, and a subscription provider, a reported plan or quota windows (usage-billed service accounts have none). */
export function isSubscriptionLogin(c: Pick<Credential, 'apiKey' | 'provider' | 'plan' | 'windows'>): boolean {
  return !c.apiKey && (SUBSCRIPTION_PROVIDERS.has(c.provider) || c.plan !== null || c.windows.length > 0);
}

export interface PlanAccountInput {
  id: string;
  authIndex: string;
  provider: string;
  label: string;
  plan: CredentialPlan | null;
}

export interface PlanValueRow {
  credentialId: string;
  authIndex: string;
  provider: string;
  label: string;
  planLabel: string | null;
  fiveHour: QuotaWindowEstimate | null;
  weekly: QuotaWindowEstimate | null;
  /** Weekly USD / 5-hour USD when both windows are unscoped and 5-hour USD is positive. */
  sessionsPerWeek: number | null;
  /** Unscoped weekly USD scaled to 30 days, when available. */
  monthlyCapacityUsd: number | null;
  price: PlanPrice | null;
  /** Monthly capacity / monthly price when both are known and price is nonzero. */
  valueMultiple: number | null;
  monthToDateUsd: number;
  /** Month-to-date USD scaled to the full month after MIN_PROJECTION_MS. */
  projectedMonthUsd: number | null;
  /** Projected USD / monthly capacity when both are known and capacity is nonzero. */
  projectedShare: number | null;
}

export interface PlanValueTotals {
  accounts: number;
  fiveHourUsd: number | null;
  weeklyUsd: number | null;
  /** Weekly total / 5-hour total when every account has a sessions-per-week ratio. */
  sessionsPerWeek: number | null;
  monthlyCapacityUsd: number | null;
  priceUsd: number | null;
  /** Valued rows' total monthly capacity / total monthly price, or null when none qualify. */
  valueMultiple: number | null;
  /** Rows with a monthly capacity and a positive price; valueMultiple covers only these. */
  valued: number;
  monthToDateUsd: number;
  projectedMonthUsd: number | null;
  /** Projected total / capacity total when every account has a projection and positive capacity. */
  projectedShare: number | null;
  /** Accounts with no price (bundled or override). */
  unpriced: number;
}

export interface PlanValueGroup {
  provider: string;
  planLabel: string | null;
  rows: PlanValueRow[];
  total: PlanValueTotals;
}

/** The quota history available to Plans and the usage charts. */
export const QUOTA_HISTORY_DAYS = 14;

export type PlanMeasurementsMode = 'fast' | 'full' | 'refresh';

export interface PlanMeasurements {
  summaries: QuotaWindowSummary[];
  source: 'off' | 'ok' | 'unavailable' | 'partial';
  remoteSpend: { day: string; authIndex: string; costUsd: number }[];
  /** True when local measurements returned immediately while ClickHouse history is loading in the background. */
  remotePending?: boolean;
}

export interface PlanValueReport {
  source: PlanMeasurements['source'];
  groups: PlanValueGroup[];
  total: PlanValueTotals;
  month: { from: number; to: number };
}

/** A full day of spend before extrapolating, so the month's first hours don't project wildly. */
export const MIN_PROJECTION_MS = 24 * 3_600_000;

export function localMonth(now: number): { from: number; to: number } {
  const date = new Date(now);
  const year = date.getFullYear(), month = date.getMonth();
  return { from: new Date(year, month, 1).getTime(), to: new Date(year, month + 1, 1).getTime() };
}

export function monthToDateByAuth(
  totals: Iterable<{ day: string; authIndex: string | null; costUsd: number }>,
  now: number,
): Map<string, number> {
  const start = localDay(localMonth(now).from);
  const today = localDay(now);
  const spend = new Map<string, number>();
  for (const { day, authIndex, costUsd } of totals) {
    if (authIndex === null || day < start || day > today) continue;
    spend.set(authIndex, (spend.get(authIndex) ?? 0) + costUsd);
  }
  return spend;
}

const unscopedRank = (s: QuotaWindowSummary): number => s.scoped ? 0 : 1;

function sumKnown(rows: readonly PlanValueRow[], read: (row: PlanValueRow) => number | null | undefined): number | null {
  let sum: number | null = null;
  for (const row of rows) {
    const value = read(row);
    if (value != null) sum = (sum ?? 0) + value;
  }
  return sum;
}

function ratio(numerator: number | null, denominator: number | null): number | null {
  return numerator !== null && denominator !== null && denominator !== 0 ? numerator / denominator : null;
}

function planTotals(rows: readonly PlanValueRow[]): PlanValueTotals {
  const fiveHourUsd = sumKnown(rows, (row) => row.fiveHour?.usdPerFull);
  const weeklyUsd = sumKnown(rows, (row) => row.weekly?.usdPerFull);
  const monthlyCapacityUsd = sumKnown(rows, (row) => row.monthlyCapacityUsd);
  const priceUsd = sumKnown(rows, (row) => row.price?.usdPerMonth);
  const projectedMonthUsd = sumKnown(rows, (row) => row.projectedMonthUsd);
  const valuedRows = rows.filter((row) => row.monthlyCapacityUsd !== null && (row.price?.usdPerMonth ?? 0) > 0);
  return {
    accounts: rows.length,
    fiveHourUsd,
    weeklyUsd,
    sessionsPerWeek: rows.every((row) => row.sessionsPerWeek !== null) ? ratio(weeklyUsd, fiveHourUsd) : null,
    monthlyCapacityUsd,
    priceUsd,
    valueMultiple: ratio(
      sumKnown(valuedRows, (row) => row.monthlyCapacityUsd),
      sumKnown(valuedRows, (row) => row.price?.usdPerMonth),
    ),
    valued: valuedRows.length,
    monthToDateUsd: rows.reduce((sum, row) => sum + row.monthToDateUsd, 0),
    projectedMonthUsd,
    projectedShare: rows.every((row) => row.projectedMonthUsd !== null && (row.monthlyCapacityUsd ?? 0) > 0)
      ? ratio(projectedMonthUsd, monthlyCapacityUsd) : null,
    unpriced: rows.filter((row) => row.price === null).length,
  };
}

export function planValueReport(input: {
  summaries: readonly QuotaWindowSummary[];
  source?: PlanMeasurements['source'];
  accounts: readonly PlanAccountInput[];
  spendByAuth: ReadonlyMap<string, number>;
  overrides: Readonly<Record<string, number>>;
  now: number;
}): PlanValueReport {
  const month = localMonth(input.now);
  const elapsed = input.now - month.from;
  const summariesByAccount = new Map<string, QuotaWindowSummary[]>();
  for (const summary of input.summaries) {
    const summaries = summariesByAccount.get(summary.credentialId);
    if (summaries) summaries.push(summary);
    else summariesByAccount.set(summary.credentialId, [summary]);
  }

  const rowsByGroup = new Map<string, PlanValueRow[]>();
  for (const account of input.accounts) {
    const summaries = summariesByAccount.get(account.id) ?? [];

    const fiveHour = bestWindowPerAccount(summaries, 'fiveHour', unscopedRank)[0] ?? null;
    const weekly = bestWindowPerAccount(summaries, 'weekly', unscopedRank)[0] ?? null;
    const sessionsPerWeek = fiveHour && weekly && !fiveHour.scoped && !weekly.scoped && fiveHour.estimate.usdPerFull > 0
      ? weekly.estimate.usdPerFull / fiveHour.estimate.usdPerFull : null;
    const monthlyCapacityUsd = weekly && !weekly.scoped ? monthlyFromWeekly(weekly.estimate.usdPerFull) : null;
    const price = planPrice(account, input.overrides);
    const monthToDateUsd = input.spendByAuth.get(account.authIndex) ?? 0;
    const projectedMonthUsd = elapsed >= MIN_PROJECTION_MS ? monthToDateUsd * (month.to - month.from) / elapsed : null;
    const row: PlanValueRow = {
      credentialId: account.id,
      authIndex: account.authIndex,
      provider: account.provider,
      label: account.label,
      planLabel: account.plan?.label ?? null,
      fiveHour: fiveHour?.estimate ?? null,
      weekly: weekly?.estimate ?? null,
      sessionsPerWeek,
      monthlyCapacityUsd,
      price,
      valueMultiple: ratio(monthlyCapacityUsd, price?.usdPerMonth ?? null),
      monthToDateUsd,
      projectedMonthUsd,
      projectedShare: ratio(projectedMonthUsd, monthlyCapacityUsd),
    };
    const key = JSON.stringify([row.provider, row.planLabel]);
    const rows = rowsByGroup.get(key);
    if (rows) rows.push(row);
    else rowsByGroup.set(key, [row]);
  }

  const groups = Array.from(rowsByGroup.values(), (rows): PlanValueGroup => {
    const { provider, planLabel } = rows[0]!;
    rows.sort((a, b) => {
      if (a.monthlyCapacityUsd === b.monthlyCapacityUsd) return a.label.localeCompare(b.label);
      if (a.monthlyCapacityUsd === null) return 1;
      if (b.monthlyCapacityUsd === null) return -1;
      return b.monthlyCapacityUsd - a.monthlyCapacityUsd;
    });
    return { provider, planLabel, rows, total: planTotals(rows) };
  });
  groups.sort((a, b) => {
    const providerOrder = a.provider.localeCompare(b.provider);
    if (providerOrder || a.planLabel === b.planLabel) return providerOrder;
    if (a.planLabel === null) return 1;
    if (b.planLabel === null) return -1;
    return a.planLabel.localeCompare(b.planLabel);
  });
  return { source: input.source ?? 'off', groups, total: planTotals(groups.flatMap((group) => group.rows)), month };
}
