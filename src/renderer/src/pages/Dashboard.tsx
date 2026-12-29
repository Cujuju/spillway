import Layers from 'lucide-solid/icons/layers';
import Plus from 'lucide-solid/icons/plus';
import RefreshCw from 'lucide-solid/icons/refresh-cw';
import Search from 'lucide-solid/icons/search';
import { batch, createMemo, createSignal, Show } from 'solid-js';
import { earlyResetWindowLabel, isEarlyResetDismissed } from '@shared/earlyResets';
import { RESET_GLYPH } from '@shared/resetTime';
import type { AppSettings } from '@shared/settings';
import type { Credential } from '@shared/types';
import { providerLabel } from '@shared/trayValues';
import { earlyResetFor, isExtraSpendWindow, type EarlyReset } from '@shared/usageWindows';
import { AccountPanel } from '../components/AccountPanel';
import { refreshFailureNotice } from '../components/BandRow';
import { HoverTip } from '../components/ChartTip';
import { KeyConsumptionPanel } from '../components/KeyConsumptionPanel';
import { PoolPanel } from '../components/PoolPanel';
import { createProviderPools } from '../components/poolModel';
import { ProviderBands } from '../components/ProviderBands';
import { ShowEmailsButton } from '../components/ShowEmailsButton';
import { Notice, Select } from '../components/ui';
import { EarlyResetBanner } from '../components/EarlyResetBanner';
import { poolWindowKey } from '../lib/forecast';
import { isString, isStringOrNull, persistedSignal } from '../lib/persisted';
import { dashboardProviders, durationChoices, lengthLineId } from '../lib/poolWindows';
import { ALL_PROVIDERS as ALL } from '../lib/providerBands';
import { providerVar } from '../lib/providers';
import { detectedEarlyResets, dismissEarlyResets, earlyResetDismissals, history, now, proxyStatus, setPage, settings, shownText, snapshot, updateSettings } from '../store';
import { PageHeader } from '../components/PageHeader';
import { DashboardProxyNotice } from '../components/DashboardProxyNotice';

const ICON_PX = 14;
const ACCOUNT_SORTS: readonly { value: AppSettings['dashboard']['accountSort']; label: string }[] = [
  { value: 'reset', label: 'Soonest reset' },
  { value: 'usage', label: 'Most left' },
  { value: 'name', label: 'Name' },
];
/** Bounds stored early-reset dismissals in localStorage across restarts. */
const MAX_DISMISSED_EARLY_RESETS = 50;
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);

const used = (c: Credential, key: string | null) => c.windows.find((w) => w.key === key)?.usedPercent ?? null;
/** Accounts with an account-wide limit reading have a quota history to chart. */
const hasQuota = (c: Credential) => !c.apiKey && c.windows.some((w) => !w.scoped && w.usedPercent !== null);
const hasChart = (c: Credential) => Boolean(c.apiKey) || hasQuota(c);
const resetAt = (c: Credential, key: string | null) => {
  const r = c.windows.find((w) => w.key === key)?.resetsAt;
  return r ? Date.parse(r) : Infinity;
};

export function Dashboard() {
  // A stored pick that no longer exists falls back below (provider(), lineId()).
  const [chosen, setChosen] = persistedSignal<string | null>('dashboard.provider', null, isStringOrNull);
  const [chosenLine, setChosenLine] = persistedSignal<string | null>('dashboard.line', null, isStringOrNull);
  const [query, setQuery] = persistedSignal('dashboard.query', '', isString);
  // Picking an account swaps the pool chart for that account's; a gone account falls back to the pool.
  const [chosenAccount, setChosenAccount] = persistedSignal<string | null>('dashboard.account', null, isStringOrNull);
  const [refreshing, setRefreshing] = createSignal(false);
  /** Last refresh or reset-credit outcome, until dismissed or replaced. */
  const [rowNotice, setRowNotice] = createSignal<{ tone: 'info' | 'warn' | 'error'; text: string } | null>(null);
  const [dismissedEarly, setDismissedEarly] = persistedSignal<string[]>('dashboard.dismissedEarlyResets', [], isStringArray);

  const allCreds = () => snapshot()?.credentials ?? [];
  // Disabled accounts take no traffic, so the page leaves them out entirely; AI Providers turns them back on.
  const creds = createMemo(() => allCreds().filter((c) => !c.disabled));
  const hiddenCount = () => allCreds().length - creds().length;
  const providers = createMemo(() => dashboardProviders(creds()));
  const multi = () => providers().length > 1;
  // Several providers open on All, so every pool's quota and drain show at once.
  const provider = () => {
    const p = chosen();
    if (p && (providers().some((x) => x.id === p) || (p === ALL && multi()))) return p;
    return multi() ? ALL : (providers()[0]?.id ?? null);
  };
  const earlyResetMap = createMemo(() => {
    const map = new Map<string, { credential: Credential; accountLabel?: string; label: string; early: EarlyReset }>();
    const s = snapshot();
    if (!s) return map;
    const byId = new Map(creds().map((c) => [c.id, c]));
    const detected = detectedEarlyResets();
    if (detected !== null) {
      for (const r of detected) {
        const credential = byId.get(r.credentialId);
        if (!credential) continue;
        map.set(`${r.credentialId}\0${r.windowKey}`, {
          credential,
          ...(r.accountLabel ? { accountLabel: r.accountLabel } : {}),
          label: r.label,
          early: {
            detectedAt: r.detectedAt,
            previousResetAt: r.previousResetAt,
            newResetAt: r.newResetAt,
            aheadByMs: r.aheadByMs,
            ...(r.previousUsedPercent !== undefined ? { previousUsedPercent: r.previousUsedPercent } : {}),
            ...(r.newUsedPercent !== undefined ? { newUsedPercent: r.newUsedPercent } : {}),
            ...(r.inPlace ? { inPlace: true } : {}),
          },
        });
      }
      return map;
    }
    const h = history();
    const at = now();
    const readAt = Date.parse(s.fetchedAt);
    for (const c of creds()) {
      for (const w of c.windows) {
        if (isExtraSpendWindow(w.key)) continue;
        const er = earlyResetFor(h, c.id, w.key, w.resetsAt, readAt, at, w.usedPercent);
        if (er) map.set(`${c.id}\0${w.key}`, { credential: c, label: earlyResetWindowLabel(c.provider, w.key, w.label), early: er });
      }
    }
    return map;
  });
  const earlyResetOf = (c: Credential, key: string) => earlyResetMap().get(`${c.id}\0${key}`)?.early ?? null;
  const earlyBannerItems = createMemo(() => {
    const legacyDismissed = new Set(dismissedEarly());
    const synced = earlyResetDismissals();
    return [...earlyResetMap().entries()]
      .filter(([, v]) => provider() === ALL || v.credential.provider === provider())
      .map(([k, v]) => ({
        id: v.early.inPlace ? `${k}\0${v.early.newResetAt}\0${v.early.detectedAt}` : `${k}\0${v.early.newResetAt}`,
        key: k.split('\0')[1]!,
        provider: v.credential.provider,
        aheadByMs: v.early.aheadByMs,
        previousUsedPercent: v.early.previousUsedPercent,
        newUsedPercent: v.early.newUsedPercent,
        ...v,
      }))
      .filter((item) => !legacyDismissed.has(item.id) && !isEarlyResetDismissed(synced, {
        provider: item.credential.provider,
        accountKey: item.credential.accountKey,
        fallbackKeys: [item.credential.id, item.credential.authIndex],
        windowKey: item.key,
        resetAt: item.early.newResetAt,
        detectedAt: item.early.detectedAt,
        inPlace: item.early.inPlace,
      }));
  });
  const dismissEarlyBanner = () => {
    const items = earlyBannerItems();
    if (!items.length) return;
    setDismissedEarly([...new Set([...dismissedEarly(), ...items.map((i) => i.id)])].slice(-MAX_DISMISSED_EARLY_RESETS));
    void dismissEarlyResets(items.map((i) => ({
      provider: i.credential.provider,
      accountKey: i.credential.accountKey,
      credentialId: i.credential.id,
      windowKey: i.key,
      resetAt: i.early.newResetAt,
      ...(i.early.inPlace ? { detectedAt: i.early.detectedAt, inPlace: true } : {}),
    })));
  };
  const credsByProvider = createMemo<Map<string, Credential[]>>((prev) => {
    const grouped = new Map<string, Credential[]>();
    for (const c of creds()) {
      const list = grouped.get(c.provider);
      if (list) list.push(c);
      else grouped.set(c.provider, [c]);
    }
    if (prev) {
      for (const [id, list] of grouped) {
        const old = prev.get(id);
        if (old && old.length === list.length && old.every((c, i) => c === list[i])) grouped.set(id, old);
      }
    }
    return grouped;
  });
  const EMPTY_CREDS: Credential[] = [];
  const credsOf = (id: string) => credsByProvider().get(id) ?? EMPTY_CREDS;
  const providerCreds = createMemo(() => (provider() === ALL ? creds() : credsOf(provider() ?? '')));
  const canShowPool = createMemo(() => providerCreds().some((c) => !c.apiKey));
  const focused = createMemo(() => providerCreds().find((c) => c.id === chosenAccount() && hasChart(c))
    ?? (canShowPool() ? null : providerCreds()[0] ?? null));
  /** Bands list every provider; an account or window from outside the filter switches the filter to its provider. */
  const followProvider = (p: string) => {
    if (provider() !== ALL && provider() !== p) setChosen(p);
  };
  const toggleAccount = (c: Credential) => batch(() => {
    followProvider(c.provider);
    setChosenAccount(canShowPool() && focused()?.id === c.id ? null : c.id);
  });
  const pickProvider = (p: string) => {
    setChosen(p);
    setChosenAccount(null);
  };
  /** A provider's cell toggles its filter; with several providers, the active one goes back to All. */
  const toggleProvider = (p: string) => pickProvider(multi() && provider() === p ? ALL : p);
  const pickLine = (id: string, p?: string) => batch(() => {
    if (p) followProvider(p);
    else if (multi() && !visibleLines().some((v) => v.line.id === id)) setChosen(ALL);
    setChosenLine(id);
    setChosenAccount(null);
  });

  // Window lengths across providers (5-hour, weekly). The chart shows one card line; the longest length by default.
  const lengths = createMemo(() => durationChoices(providers().map((p) => credsOf(p.id))));
  const cards = createProviderPools(() => providers().map((p) => p.id), credsOf, lengths, () => snapshot()?.strategy ?? '');
  /** A row's forecast comes from its provider's pool projection for that window, so rows and cards agree. */
  const forecastOf = (c: Credential, key: string) =>
    cards().find((p) => p.id === c.provider)?.lines().find((l) => l.model.keyOf(c) === key)?.model.forecast()?.accounts.get(c.id) ?? null;
  // Lines of the providers in view; the chart only picks among these, so it never charts an empty window.
  const visibleCards = () => cards().filter((c) => provider() === ALL || c.id === provider());
  const visibleLines = createMemo(() => visibleCards().flatMap((c) => c.lines().map((line) => ({ provider: c.id, line }))));
  // API-key-only providers never report limits, so the legend leaves them out.
  const chartProviders = () => visibleCards().filter((c) => !c.keysOnly()).map((c) => c.id);
  const visibleLengths = () => lengths().filter((l) => visibleLines().some((v) => v.line.id === lengthLineId(l.value)));
  const lineId = () => {
    const c = chosenLine();
    if (c && visibleLines().some((v) => v.line.id === c)) return c;
    const longest = visibleLengths().at(-1)?.value;
    return longest ? lengthLineId(longest) : null;
  };
  const modelsOf = (id: string) => visibleLines().filter((v) => v.line.id === id).map((v) => v.line.model);
  const markersOf = (id: string) => {
    const models = modelsOf(id);
    return models.flatMap((m) => {
      const prov = m.provider();
      return credsOf(prov).flatMap((c) => {
        const key = m.keyOf(c);
        const er = key && earlyResetOf(c, key);
        return er ? [{ t: er.detectedAt, label: `${RESET_GLYPH} Early reset`, color: providerVar(prov) }] : [];
      });
    });
  };
  // Chart window picker: each length in view, plus a charted scoped line; the tooltip names the providers it charts.
  const chartWindows = createMemo(() => {
    const charted = (id: string) => visibleLines().filter((v) => v.line.id === id).map((v) => providerLabel(v.provider)).join(', ');
    const options = visibleLengths().map((l) => ({ value: lengthLineId(l.value), label: l.label, tipRows: [{ label: 'Charts', value: charted(lengthLineId(l.value)) }] }));
    const scoped = visibleLines().find((v) => v.line.scoped && v.line.id === lineId());
    if (scoped) options.push({ value: scoped.line.id, label: scoped.line.label(), tipRows: [{ label: 'Charts', value: charted(scoped.line.id) }] });
    return options;
  });
  // Each provider sorts by its own widest window; keys differ between providers.
  const sortKeys = createMemo(() => new Map(providers().map((p) => [p.id, poolWindowKey(credsOf(p.id))])));
  const loaded = () => creds().filter((c) => c.windows.some((w) => w.usedPercent !== null)).length;

  // Every provider's accounts, searched and sorted; bands group them by provider.
  const rows = createMemo(() => {
    const q = query().trim().toLowerCase();
    const sort = settings().dashboard.accountSort;
    const list = creds()
      .filter((c) => !q || [c.label, c.email ?? '', c.name, c.note ?? ''].some((s) => s.toLowerCase().includes(q)))
      .map((c) => {
        const key = sortKeys().get(c.provider) ?? null;
        return { c, used: used(c, key) ?? Infinity, resetAt: resetAt(c, key) };
      });
    list.sort((a, b) => {
      if (sort === 'name') return a.c.label.localeCompare(b.c.label);
      return sort === 'usage' ? a.used - b.used : a.resetAt - b.resetAt;
    });
    return list.map((r) => r.c);
  });
  const rowsByProvider = createMemo(() => {
    const grouped = new Map<string, Credential[]>();
    for (const c of rows()) {
      const list = grouped.get(c.provider);
      if (list) list.push(c);
      else grouped.set(c.provider, [c]);
    }
    return grouped;
  });
  const rowsOf = (id: string) => rowsByProvider().get(id) ?? EMPTY_CREDS;

  const refreshAll = async () => {
    setRefreshing(true);
    try {
      await window.api.usageRefresh();
      setRowNotice(null);
    } catch (err) {
      setRowNotice(refreshFailureNotice(err));
    } finally {
      setRefreshing(false);
    }
  };
  const proxyState = () => proxyStatus()?.state ?? 'stopped';

  return (
    <>
      <PageHeader class="single-row">
        <div class="title-line">
          <h1 class="dash-title">Quota Management</h1>
          <span class="dash-meta">{creds().length} credentials · <span class="loaded">{loaded()} with quota data</span>
            <Show when={hiddenCount() > 0}> · {hiddenCount()} disabled, not shown</Show></span>
        </div>
        <div class="dash-actions">
          <ShowEmailsButton class="btn ghost icon-btn" iconOnly />
          <HoverTip title="Refresh all credentials" rows={[]} note={proxyState() === 'running' ? undefined : 'Start the proxy to refresh.'} layout="contents">
            <button type="button" class="btn ghost icon-btn" aria-label="Refresh all credentials" disabled={refreshing() || proxyState() !== 'running'} onClick={() => void refreshAll()}>
              <RefreshCw size={ICON_PX} class={refreshing() ? 'spin' : undefined} />
            </button>
          </HoverTip>
        </div>
      </PageHeader>

      <DashboardProxyNotice state={proxyState()} />
      <EarlyResetBanner class="info" dismissClass="btn" items={earlyBannerItems()} onDismiss={dismissEarlyBanner} />
      <Show when={rowNotice()}>
        {(n) => (
          <Notice tone={n().tone}>
            <span class="spacer">{shownText(n().text)}</span>
            <button class="btn" onClick={() => setRowNotice(null)}>Dismiss</button>
          </Notice>
        )}
      </Show>

      <Show
        when={creds().length > 0}
        fallback={
          <Show
            when={hiddenCount() > 0}
            fallback={
              <div class="empty-state">
                <h3>No credentials yet</h3>
                <p>Add a subscription login or an API key in AI Providers to start routing requests.</p>
                <button class="btn primary" onClick={() => setPage('providers')}>
                  <Plus size={ICON_PX} /> Add account
                </button>
              </div>
            }
          >
            <div class="empty-state">
              <h3>Every account is disabled</h3>
              <p>Turn an account on in AI Providers to see its quota here.</p>
              <button class="btn primary" onClick={() => setPage('providers')}>Open AI Providers</button>
            </div>
          </Show>
        }
      >
        <div class="toolbar band-controls">
          <Show when={multi()}>
            <button type="button" class="btn band-all" classList={{ active: provider() === ALL }} aria-pressed={provider() === ALL} onClick={() => pickProvider(ALL)}>
              <Layers size={ICON_PX} /> All <span class="count">{creds().length}</span>
            </button>
          </Show>
          <label class="search">
            <Search size={ICON_PX} />
            <input placeholder="Search by name or email" aria-label="Search accounts" value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
          </label>
          <Select label="Sort accounts" value={settings().dashboard.accountSort} options={ACCOUNT_SORTS}
            onChange={(v) => void updateSettings((d) => { d.dashboard.accountSort = v; })} />
        </div>
        <Show when={rows().length > 0} fallback={<div class="empty-state">No accounts match “{query()}”.</div>}>
          <ProviderBands
            pools={cards()}
            rowsOf={rowsOf}
            canFilter={multi()}
            selected={multi() && provider() !== ALL ? provider() : null}
            chosenLine={lineId()}
            focusedId={focused()?.id ?? null}
            canChart={hasChart}
            onProvider={toggleProvider}
            onAccount={toggleAccount}
            onLine={pickLine}
            forecastOf={forecastOf}
            earlyResetOf={earlyResetOf}
            onNotice={(tone, text) => setRowNotice({ tone, text })}
          />
        </Show>
        <Show
          when={focused()}
          fallback={
            <PoolPanel modelsOf={modelsOf} markersOf={markersOf} providers={chartProviders()} windows={chartWindows()} line={lineId()} onLine={pickLine} />
          }
        >
          {(c) => (
            <Show when={c().apiKey} fallback={<AccountPanel credential={c()} earlyResetOf={earlyResetOf} onClose={() => setChosenAccount(null)} />}>
              <KeyConsumptionPanel credential={c()} onClose={canShowPool() ? () => setChosenAccount(null) : undefined} />
            </Show>
          )}
        </Show>

      </Show>
    </>
  );
}
