import { Plus, RefreshCw, Search } from '@/lib/icons';
import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js';
import { RESET_GLYPH } from '@shared/resetTime';
import type { AppSettings } from '@shared/settings';
import type { Credential } from '@shared/types';
import { providerLabel } from '@shared/trayValues';
import { earlyResetFor, type EarlyReset } from '@shared/usageWindows';
import { AccountPanel } from '../components/AccountPanel';
import { HoverTip } from '../components/ChartTip';
import { AccountRow } from '../components/AccountRow';
import { PoolPanel } from '../components/PoolPanel';
import { createProviderPools } from '../components/poolModel';
import { ALL_PROVIDERS as ALL, ProviderCards } from '../components/ProviderCards';
import { ShowEmailsButton } from '../components/ShowEmailsButton';
import { Notice, Select } from '../components/ui';
import { poolWindowKey } from '../lib/forecast';
import { compactDuration } from '../lib/format';
import { isString, isStringOrNull, persistedSignal } from '../lib/persisted';
import { durationChoices, lengthLineId } from '../lib/poolWindows';
import { providerVar } from '../lib/providers';
import { history, proxyStatus, setPage, settings, shownText, snapshot, updateSettings, usageError } from '../store';
import { PageHeader } from '../components/PageHeader';

const ICON_PX = 14;
const ACCOUNT_SORTS: readonly { value: AppSettings['dashboard']['accountSort']; label: string }[] = [
  { value: 'reset', label: 'Soonest reset' },
  { value: 'usage', label: 'Most left' },
  { value: 'name', label: 'Name' },
];
/** Claude first: it is the provider this app was built around; the rest by account count. */
const PRIMARY_PROVIDER = 'claude';
/** Bounds stored early-reset dismissals in localStorage across restarts. */
const MAX_DISMISSED_EARLY_RESETS = 50;
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);

const used = (c: Credential, key: string | null) => c.windows.find((w) => w.key === key)?.usedPercent ?? null;
/** Accounts with an account-wide limit reading have a quota history to chart. */
const hasQuota = (c: Credential) => !c.apiKey && c.windows.some((w) => !w.scoped && w.usedPercent !== null);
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
  /** Last reset-credit outcome from a row, until dismissed or replaced. */
  const [rowNotice, setRowNotice] = createSignal<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [dismissedEarly, setDismissedEarly] = persistedSignal<string[]>('dashboard.dismissedEarlyResets', [], isStringArray);

  const allCreds = () => snapshot()?.credentials ?? [];
  // Disabled accounts take no traffic, so the page leaves them out entirely; AI Providers turns them back on.
  const creds = createMemo(() => allCreds().filter((c) => !c.disabled));
  const hiddenCount = () => allCreds().length - creds().length;
  const providers = createMemo(() => {
    const counts = new Map<string, number>();
    for (const c of creds()) counts.set(c.provider, (counts.get(c.provider) ?? 0) + 1);
    return [...counts]
      .map(([id, count]) => ({ id, count }))
      .sort((a, b) => Number(b.id === PRIMARY_PROVIDER) - Number(a.id === PRIMARY_PROVIDER) || b.count - a.count);
  });
  const multi = () => providers().length > 1;
  // Several providers open on All, so every pool's quota and drain show at once.
  const provider = () => {
    const p = chosen();
    if (p && (providers().some((x) => x.id === p) || (p === ALL && multi()))) return p;
    return multi() ? ALL : (providers()[0]?.id ?? null);
  };
  const earlyResetMap = createMemo(() => {
    const h = history();
    const map = new Map<string, { credential: Credential; label: string; early: EarlyReset }>();
    for (const c of creds()) {
      for (const w of c.windows) {
        const er = earlyResetFor(h, c.id, w.key, w.resetsAt);
        if (er) map.set(`${c.id}\0${w.key}`, { credential: c, label: w.label, early: er });
      }
    }
    return map;
  });
  const earlyResetOf = (c: Credential, key: string) => earlyResetMap().get(`${c.id}\0${key}`)?.early ?? null;
  const earlyBannerItems = createMemo(() => {
    const dismissed = new Set(dismissedEarly());
    return [...earlyResetMap().entries()]
      .filter(([, v]) => provider() === ALL || v.credential.provider === provider())
      .map(([k, v]) => ({ id: `${k}\0${v.early.newResetAt}`, ...v }))
      .filter((item) => !dismissed.has(item.id));
  });
  const dismissEarlyBanner = () =>
    setDismissedEarly([...new Set([...dismissedEarly(), ...earlyBannerItems().map((i) => i.id)])].slice(-MAX_DISMISSED_EARLY_RESETS));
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
  const focused = () => creds().find((c) => c.id === chosenAccount() && hasQuota(c)) ?? null;
  const toggleAccount = (id: string) => setChosenAccount(focused()?.id === id ? null : id);
  const pickProvider = (p: string) => {
    setChosen(p);
    setChosenAccount(null);
  };
  const pickLine = (id: string) => {
    setChosenLine(id);
    setChosenAccount(null);
  };
  const providerCreds = createMemo(() => (provider() === ALL ? creds() : credsOf(provider() ?? '')));

  // Window lengths across providers (5-hour, weekly). The chart shows one card line; the longest length by default.
  const lengths = createMemo(() => durationChoices(providers().map((p) => credsOf(p.id))));
  const cards = createProviderPools(() => providers().map((p) => p.id), credsOf, lengths, () => snapshot()?.strategy ?? '');
  /** A row's forecast comes from its provider's pool projection for that window, so rows and cards agree. */
  const forecastOf = (c: Credential, key: string) =>
    cards().find((p) => p.id === c.provider)?.lines().find((l) => l.model.key() === key)?.model.forecast()?.accounts.get(c.id) ?? null;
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
      const key = m.key();
      if (!key) return [];
      const prov = m.provider();
      return credsOf(prov).flatMap((c) => {
        const er = earlyResetOf(c, key);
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

  const rows = createMemo(() => {
    const q = query().trim().toLowerCase();
    const sort = settings().dashboard.accountSort;
    const list = providerCreds()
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

  const refreshAll = async () => {
    setRefreshing(true);
    try {
      await window.api.usageRefresh();
    } catch (err) {
      setRowNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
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

      <Switch>
        <Match when={proxyState() === 'missing-binary'}>
          <Notice tone="error">
            The proxy executable was not found. Set its path on the Proxy page.
            <button class="btn" onClick={() => setPage('proxy')}>Open Proxy</button>
          </Notice>
        </Match>
        <Match when={proxyState() !== 'running'}>
          <Notice>
            <span class="spacer">The proxy is {proxyState()}. Usage updates resume when it runs.</span>
            <button class="btn" disabled={proxyState() === 'starting'} onClick={() => void window.api.proxyStart()}>Start proxy</button>
          </Notice>
        </Match>
        <Match when={usageError()}>
          <Notice tone="error">Usage lookup failed: {shownText(usageError()!)}</Notice>
        </Match>
      </Switch>
      <Show when={earlyBannerItems().length > 0}>
        <Notice>
          <span class="spacer">
            <span class="badge compact accent">{RESET_GLYPH} Early reset</span>{' '}
            {earlyBannerItems().map((item) => `${providerLabel(item.credential.provider)} reset ${item.label} ${compactDuration(item.early.aheadByMs)} ahead of schedule`).join(' · ')}
          </span>
          <button class="btn" onClick={dismissEarlyBanner}>Dismiss</button>
        </Notice>
      </Show>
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
        <ProviderCards
          pools={cards()}
          showAll={multi()}
          total={creds().length}
          selected={provider()}
          chosenLine={lineId()}
          onSelect={pickProvider}
          onLine={pickLine}
        />
        {/* API keys report no limits, so a keys-only view has nothing to chart. */}
        <Show
          when={focused()}
          fallback={
            <Show when={!providerCreds().every((c) => c.apiKey)}>
              <PoolPanel modelsOf={modelsOf} markersOf={markersOf} providers={chartProviders()} windows={chartWindows()} line={lineId()} onLine={pickLine} />
            </Show>
          }
        >
          {(c) => <AccountPanel credential={c()} onClose={() => setChosenAccount(null)} />}
        </Show>

        <div class="toolbar">
          <label class="search">
            <Search size={ICON_PX} />
            <input placeholder="Search by name or email" value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
          </label>
          <Select label="Sort accounts" value={settings().dashboard.accountSort} options={ACCOUNT_SORTS}
            onChange={(v) => void updateSettings((d) => { d.dashboard.accountSort = v; })} />
        </div>
        {/* Slots: the most limit bars any row shows, so the bars block is as wide as the fullest row. */}
        <div class="account-list" style={{ '--limit-slots': Math.max(1, ...rows().map((c) => c.windows.length)) }}>
          <For each={rows()} fallback={<div class="empty-state">No accounts match “{query()}”.</div>}>
            {(c) => <AccountRow credential={c} selected={focused()?.id === c.id} onSelect={hasQuota(c) ? () => toggleAccount(c.id) : undefined} forecastOf={(key) => forecastOf(c, key)} earlyResetOf={(key) => earlyResetOf(c, key)} onNotice={(tone, text) => setRowNotice({ tone, text })} />}
          </For>
        </div>
      </Show>
    </>
  );
}
