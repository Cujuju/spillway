import { mixOklch, mixSrgb } from '@shared/colorMix';
import type { WatchQuota, WatchReading } from '@shared/mobileCompanion';
import { orderProviderQuotaPools, quotaRowID } from '@shared/mobileQuotaActivity';
import { maskEmails } from '@shared/privacy';
import { providerColorKey, providerColors } from '@shared/providerColors';
import { darkTheme, resolveTheme } from '@shared/themes';
import { providerLabel } from '@shared/trayValues';
import { exhaustedBlocker } from '@shared/usageWindows';
import { dashboardProviders } from '../renderer/src/lib/poolWindows';
import { isExhausted, quotaBlend, QUOTA_FILL_SHARE } from '../renderer/src/lib/quotaColor';
import type { QuotaPoolRow } from './mobileProviderQuotaPools';

const FULL = 100;
const MS_PER_SECOND = 1000;

function unixSeconds(iso: string | null | undefined): number | null {
  const ms = Date.parse(iso ?? '');
  return Number.isFinite(ms) ? ms / MS_PER_SECOND : null;
}

/** Everything Apple Watch draws, in the desktop's names, colours and default provider order. watchOS is dark, so a light theme sends its dark sibling. */
export function watchQuota(rows: QuotaPoolRow[], look: { quotaAt: string | null; theme: string; showEmails: boolean }): WatchQuota {
  const { palette } = darkTheme(resolveTheme(look.theme, true));
  const brands = providerColors(palette.text);
  const reading = (label: string, used: number | null, rejected: boolean, resetsAt?: string | null, capped = false): WatchReading => {
    const exhausted = capped || isExhausted(used, rejected);
    const { from, to, toShare } = quotaBlend(used, rejected);
    return {
      label, exhausted, resetsAt: unixSeconds(resetsAt),
      ...(capped ? { capped: true } : {}),
      left: exhausted ? 0 : used === null ? null : Math.min(FULL, Math.max(0, FULL - used)),
      color: capped ? palette.muted : mixSrgb(palette.background, mixOklch(palette[from], palette[to], toShare / FULL), QUOTA_FILL_SHARE / FULL),
    };
  };
  // Antigravity's rows share their accounts, so count each provider once.
  const accounts = [...new Map(rows.map((row) => [row.provider, row.accounts])).values()].flat();
  const providers = dashboardProviders(accounts).map(({ id }) => id);
  return {
    quotaAt: unixSeconds(look.quotaAt),
    colors: { background: palette.background, card: palette.surface, track: palette.input, text: palette.text, secondary: palette.secondary, critical: palette.red },
    pools: orderProviderQuotaPools(rows, providers).map((row) => {
      const reported = row.columns.filter(({ pool, windowOf }) => pool || row.accounts.some((c) => windowOf(c)));
      const columns = reported.length ? reported : row.columns;
      return {
        id: quotaRowID(row),
        provider: row.provider,
        name: row.label ?? providerLabel(row.provider),
        color: brands[providerColorKey(row.provider)],
        readings: columns.map(({ label, pool, capped }) => reading(label, pool && FULL - pool.remaining, false, null, !!capped)),
        accounts: row.accounts.map((c) => ({
          id: c.authIndex,
          label: look.showEmails ? c.label : maskEmails(c.label),
          readings: columns.map(({ label, windowOf }) => {
            const w = windowOf(c);
            const capped = w ? exhaustedBlocker(w, c.windows, row.provider) !== null : false;
            return reading(label, w?.usedPercent ?? null, w?.status === 'rejected', w?.resetsAt, capped);
          }),
        })),
      };
    }),
  };
}
