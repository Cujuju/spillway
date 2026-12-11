/** Date the bundled prices were checked against the providers' pricing pages. */
export const PLAN_PRICES_CHECKED = '2026-12-10';

export interface BundledPlanPrice {
  provider: string;
  tier: string;
  usdPerMonth: number;
}

export const BUNDLED_PLAN_PRICES: readonly BundledPlanPrice[] = [
  { provider: 'claude', tier: 'default_claude_ai', usdPerMonth: 20 },
  { provider: 'claude', tier: 'default_claude_max_5x', usdPerMonth: 100 },
  { provider: 'claude', tier: 'default_claude_max_20x', usdPerMonth: 200 },
  { provider: 'codex', tier: 'plus', usdPerMonth: 20 },
  { provider: 'codex', tier: 'prolite', usdPerMonth: 100 },
  { provider: 'codex', tier: 'pro', usdPerMonth: 200 },
  { provider: 'codex', tier: 'promax', usdPerMonth: 500 },
  // Google AI Pro. AI Ultra's 5x ($99.99) and 20x ($199.99) plans share one tier id; 20x users set an override.
  { provider: 'antigravity', tier: 'g1-pro-tier', usdPerMonth: 19.99 },
  { provider: 'antigravity', tier: 'g1-ultra-tier', usdPerMonth: 99.99 },
];

/** Providers whose logins are subscriptions, so they list before their plan or first quota lookup arrives. */
export const SUBSCRIPTION_PROVIDERS: ReadonlySet<string> = new Set(BUNDLED_PLAN_PRICES.map((price) => price.provider));

export interface PlanPrice {
  usdPerMonth: number;
  source: 'override' | 'bundled';
}

export function bundledPlanPrice(provider: string, tier: string | null | undefined): number | null {
  return BUNDLED_PLAN_PRICES.find((price) => price.provider === provider && price.tier === tier)?.usdPerMonth ?? null;
}

export function planPrice(
  account: { id: string; provider: string; plan: { tier: string } | null },
  overrides: Readonly<Record<string, number>>,
): PlanPrice | null {
  const override = Object.hasOwn(overrides, account.id) ? overrides[account.id] : undefined;
  if (override !== undefined) return { usdPerMonth: override, source: 'override' };
  const bundled = bundledPlanPrice(account.provider, account.plan?.tier);
  return bundled === null ? null : { usdPerMonth: bundled, source: 'bundled' };
}
