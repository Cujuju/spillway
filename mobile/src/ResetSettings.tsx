import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js';
import { HoldIndicator, useHoldAction } from '@cujuju/solidjs-hold-action';
import type { MobileAccount, MobileSnapshot } from '@shared/mobileCompanion';
import { providerLabel } from '@shared/trayValues';
import { ProviderGlyph } from '@/components/ui';
import { dateTime } from '@/lib/format';
import ChevronLeft from 'lucide-solid/icons/chevron-left';
import ChevronRight from 'lucide-solid/icons/chevron-right';
import Lock from 'lucide-solid/icons/lock';
import RotateCcw from 'lucide-solid/icons/rotate-ccw';
import {
  AWAITING_REFRESH_NOTE, createHoldBinding, groupGrants, hasResetCredits, isAwaitingRefresh, outcomeText, resetMode, restoresText, unusableNote, type GrantScope,
} from '@/lib/resetGrants';
import { desktop } from './desktop';

/** Matches the desktop badge: spending cannot be undone, so it takes a deliberate two-second hold. */
const RESET_HOLD_MS = 2_000;
const HOLD_SECONDS = RESET_HOLD_MS / 1_000;
const ROW_ICON_PX = 18;
const CHIP_ICON_PX = 12;
const BUTTON_ICON_PX = 15;

/** Codex spends by provider default, so its hold binds to this fixed key instead of a grant ID. */
const PROVIDER_DEFAULT = 'provider-default';

const SCOPE_TITLE: Record<GrantScope, string> = { fable: 'Fable resets', general: 'General resets', unknown: 'Unrecognized resets' };

const credentialOf = (a: MobileAccount) => ({ provider: a.provider, resetCredits: a.resetCredits ?? null });
const upcoming = (expiries: readonly string[], at: number) => expiries.filter((t) => Date.parse(t) > at);

/** One spendable (or locked) kind of reset on an account. `target` is what a hold spends; null when nothing is usable. */
interface ResetKind {
  key: string;
  title: string;
  held: number;
  usable: number;
  target: string | null;
  grantId: string | undefined;
  scope: GrantScope | undefined;
  restores: string | null;
  expiries: string[];
  note: string;
}

/** Every kind stays locked while an applied reset awaits a usage re-read. */
export function resetKinds(account: MobileAccount, at: number): ResetKind[] {
  const kinds = heldKinds(account, at);
  return isAwaitingRefresh(credentialOf(account))
    ? kinds.map((k) => ({ ...k, usable: 0, target: null, grantId: undefined, note: AWAITING_REFRESH_NOTE }))
    : kinds;
}

function heldKinds(account: MobileAccount, at: number): ResetKind[] {
  const credits = account.resetCredits;
  if (!credits) return [];
  switch (resetMode(credentialOf(account))) {
    case 'grants':
      return groupGrants(credits.grants ?? [], at).map((g) => {
        const shown = g.target ?? g.grants[0];
        return {
          key: g.scope, title: SCOPE_TITLE[g.scope], held: g.available, usable: g.target ? g.applicable : 0,
          target: g.target?.id ?? null, grantId: g.target?.id, scope: g.scope,
          restores: shown?.clears.length ? restoresText(shown.clears, account.windows) : null,
          expiries: g.expiries, note: unusableNote(g, at),
        };
      });
    case 'untyped':
      return [{
        key: 'untyped', title: 'Rate-limit resets', held: credits.available, usable: 0, target: null, grantId: undefined, scope: undefined,
        restores: null, expiries: upcoming(credits.expiries, at), note: 'Reset type not reported, so it cannot be used. Refresh to look it up.',
      }];
    case 'credits':
      return [{
        key: 'credits', title: 'Rate-limit reset credits', held: credits.available, usable: credits.applicable,
        target: credits.applicable > 0 ? PROVIDER_DEFAULT : null, grantId: undefined, scope: undefined,
        restores: null, expiries: upcoming(credits.expiries, at), note: 'Not currently redeemable.',
      }];
  }
}

export function resetTotals(accounts: readonly MobileAccount[], at: number): { held: number; usable: number } {
  return accounts.flatMap((a) => resetKinds(a, at)).reduce((t, k) => ({ held: t.held + k.held, usable: t.usable + k.usable }), { held: 0, usable: 0 });
}

const resetAccounts = (snapshot: MobileSnapshot) => snapshot.accounts.filter((a) => a.id && hasResetCredits(credentialOf(a)));
const heldText = (n: number) => `${n} ${n === 1 ? 'reset' : 'resets'}`;

/** Dashboard indicator: held count, accent when one is usable now. */
export function ResetChip(props: { account: MobileAccount; at: number; onOpen?: () => void }) {
  const totals = createMemo(() => resetTotals([props.account], props.at));
  return (
    <Show when={hasResetCredits(credentialOf(props.account)) && totals().held > 0}>
      <button type="button" class="reset-chip" classList={{ usable: totals().usable > 0 }} onClick={() => props.onOpen?.()}
        aria-label={`${heldText(totals().held)}, ${totals().usable} usable now. Open resets.`}>
        <Show when={totals().usable > 0} fallback={<Lock size={CHIP_ICON_PX} aria-hidden="true" />}><RotateCcw size={CHIP_ICON_PX} aria-hidden="true" /></Show>
        {totals().held}
      </button>
    </Show>
  );
}

export function ResetSettingsEntry(props: { snapshot: MobileSnapshot; onOpen: () => void }) {
  const totals = createMemo(() => resetTotals(resetAccounts(props.snapshot), props.snapshot.fetchedAt));
  const value = () => (totals().held ? `${totals().held} held · ${totals().usable} usable` : 'None');
  return (
    <button type="button" class="settings-row" onClick={props.onOpen}>
      <span class="settings-icon" aria-hidden="true"><RotateCcw size={ROW_ICON_PX} /></span>
      <span class="settings-row-label">Provider resets</span>
      <span class="settings-row-value" classList={{ 'reset-usable': totals().usable > 0 }}>{value()}</span>
      <ChevronRight size={16} class="settings-chevron" />
    </button>
  );
}

function HoldToApply(props: { kind: ResetKind; desktopId: string | undefined; offline: boolean; onSpend: (kind: ResetKind) => Promise<void> }) {
  const [busy, setBusy] = createSignal(false);
  const enabled = () => props.kind.target !== null && !props.offline && !busy();
  // Keyed by desktop too: a Codex target is the same on every desktop, and a switch mid-hold must cancel it.
  const spendable = () => (props.offline || props.kind.target === null ? null : JSON.stringify([props.desktopId, props.kind.target]));
  const hold = useHoldAction({
    durationMs: RESET_HOLD_MS,
    enabled,
    onCancel: () => binding.release(),
    onComplete: () => {
      if (binding.take() === null) return;
      setBusy(true);
      void props.onSpend(props.kind).finally(() => setBusy(false));
    },
  });
  const binding = createHoldBinding(spendable, () => hold.cancel());
  const label = () => (busy() ? 'Applying…' : hold.holding() ? 'Keep holding…' : 'Hold to apply');
  return (
    <button type="button" class="reset-hold" disabled={!enabled()} {...hold.handlers}
      aria-label={`${props.kind.title}. Hold ${HOLD_SECONDS} seconds to apply one.`}
      onPointerDown={(e) => { hold.handlers.onPointerDown(e); if (hold.holding()) binding.bind(); }}
      onClick={(e) => hold.shouldSuppressClick() && e.preventDefault()}>
      <Show when={hold.holding()}><span class="reset-hold-fill" aria-hidden="true"><HoldIndicator progress={hold.progress} shape="bar" stroke="var(--color-accent-border)" /></span></Show>
      <RotateCcw size={BUTTON_ICON_PX} aria-hidden="true" />
      <span>{label()}</span>
    </button>
  );
}

function KindRow(props: { kind: ResetKind; desktopId: string | undefined; offline: boolean; onSpend: (kind: ResetKind) => Promise<void> }) {
  const note = () => (props.kind.target === null ? props.kind.note : props.offline ? 'Start the proxy on desktop to apply one.' : null);
  return (
    <div class="reset-kind">
      <div class="reset-kind-head">
        <strong>{props.kind.title}</strong>
        <span class="reset-count" classList={{ usable: props.kind.target !== null }}>{props.kind.held} held</span>
      </div>
      <dl class="reset-details">
        <div><dt>Usable now</dt><dd>{props.kind.usable}</dd></div>
        <Show when={props.kind.restores}>{(text) => <div><dt>Restores</dt><dd>{text()}</dd></div>}</Show>
        <For each={props.kind.expiries}>{(t) => <div><dt>Expires</dt><dd>{dateTime(t)}</dd></div>}</For>
      </dl>
      <Show when={note()}>{(text) => <p class="secondary reset-note">{text()}</p>}</Show>
      <Show when={props.kind.target !== null}>
        <HoldToApply kind={props.kind} desktopId={props.desktopId} offline={props.offline} onSpend={props.onSpend} />
      </Show>
    </div>
  );
}

/** Keyed by kind: each refresh rebuilds the kinds, and a re-created button would drop its hold. */
function AccountCard(props: { account: MobileAccount; at: number; desktopId: string | undefined; offline: boolean; onSpend: (kind: ResetKind) => Promise<void> }) {
  const kinds = createMemo(() => resetKinds(props.account, props.at));
  return (
    <section class="settings-group">
      <h2 class="section-label reset-account-label">
        <span aria-hidden="true"><ProviderGlyph provider={props.account.provider} size="sm" /></span>
        {props.account.label === providerLabel(props.account.provider) ? props.account.label : `${providerLabel(props.account.provider)} · ${props.account.label}`}
      </h2>
      <div class="card reset-card">
        <For each={kinds().map((k) => k.key)}>{(key) => (
          <Show when={kinds().find((k) => k.key === key)}>{(kind) => <KindRow kind={kind()} desktopId={props.desktopId} offline={props.offline} onSpend={props.onSpend} />}</Show>
        )}</For>
        <Show when={props.account.resetCredits?.checkedAt}>{(at) => <p class="secondary reset-checked">Checked {dateTime(at())}</p>}</Show>
      </div>
    </section>
  );
}

export function ResetSettingsScreen(props: { snapshot: MobileSnapshot; onBack: () => void; onSpent: () => void }) {
  const [message, setMessage] = createSignal<{ text: string; error: boolean } | null>(null);
  const accounts = createMemo(() => resetAccounts(props.snapshot));
  const accountIds = createMemo(() => accounts().map((a) => a.id!));
  const offline = () => props.snapshot.proxyState !== 'running';

  const spend = async (account: MobileAccount, kind: ResetKind) => {
    setMessage(null);
    try {
      // The serving desktop stamps every snapshot; a missing stamp fails its request check instead of spending.
      const outcome = await desktop.useResetCredit(props.snapshot.desktopId ?? '', account.id!, kind.grantId);
      setMessage({ text: outcomeText(outcome, account.label, kind.scope), error: false });
    } catch (e) {
      setMessage({ text: e instanceof Error ? e.message : String(e), error: true });
    } finally {
      props.onSpent();
    }
  };

  return (
    <>
      <header class="live-nav">
        <button type="button" onClick={props.onBack}><ChevronLeft size={18} />Settings</button>
        <h1>Resets</h1>
      </header>
      <div class="settings-index">
        <Show when={message()}>{(m) => <div class="notice" classList={{ 'reset-error': m().error }} role="status">{m().text}</div>}</Show>
        <For each={accountIds()} fallback={<div class="card empty"><p>No provider reset credits held.</p></div>}>{(id) => (
          <Show when={accounts().find((a) => a.id === id)}>{(account) => (
            <AccountCard account={account()} at={props.snapshot.fetchedAt} desktopId={props.snapshot.desktopId} offline={offline()} onSpend={(kind) => spend(account(), kind)} />
          )}</Show>
        )}</For>
        <p class="secondary settings-footnote">Applying a reset spends it at the provider and can't be undone.</p>
      </div>
    </>
  );
}
