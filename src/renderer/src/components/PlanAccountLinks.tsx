import { createMemo, For, Show } from 'solid-js';
import RotateCcw from 'lucide-solid/icons/rotate-ccw';
import {
  PLAN_ALIAS_IGNORE,
  parsePlanAccountAliasKey,
  planAccountAliasKey,
  type PlanAccountInput,
  type UnmatchedAccountReason,
  type UnmatchedPlanAccount,
} from '@shared/planValue';
import { maskEmails } from '@shared/privacy';
import { appLocale } from '@shared/timeFormat';
import { providerLabel } from '@shared/trayValues';
import { settings, updateSettings } from '../store';
import { ProviderGlyph, Select, type SelectOption } from './ui';

const ICON_PX = 14;
const SHORT_ID_CHARS = 8;

const plural = (n: number, one: string, many: string) => `${n.toLocaleString(appLocale())} ${n === 1 ? one : many}`;
const shortId = (id: string) => (id.length > SHORT_ID_CHARS ? id.slice(0, SHORT_ID_CHARS) : id);

const reasonText: Record<UnmatchedAccountReason, string> = {
  'no-links': 'Source has not exported account links yet',
  'unlisted-auth': 'Not in this source’s current account links',
  ambiguous: 'Auth index changed accounts during this period',
};

function aliasOptions(accounts: readonly PlanAccountInput[], provider: string, allowedAccountIds?: readonly string[]): SelectOption<string>[] {
  const allowed = allowedAccountIds ? new Set(allowedAccountIds) : null;
  const sameProvider = accounts
    .filter((a) => a.provider === provider && (!allowed || allowed.has(a.id)))
    .map((a) => ({
      value: a.id,
      label: a.plan?.label ? `${a.plan.label} · ${a.label}` : a.label,
    }));
  return [...sameProvider, { value: PLAN_ALIAS_IGNORE, label: 'Ignore (API key or other)' }];
}

/** Expandable panel on Activity → Plans for matching or ignoring unmatched ClickHouse accounts. */
export function PlanAccountLinks(props: {
  unmatched: readonly UnmatchedPlanAccount[];
  sourceLabels: Readonly<Record<string, string>>;
  accounts: readonly PlanAccountInput[];
}) {
  const mask = (text: string) => (settings().dashboard.showEmails ? text : maskEmails(text));
  const accountById = createMemo(() => new Map(props.accounts.map((a) => [a.id, a])));
  const saved = createMemo(() => {
    const entries = Object.entries(settings().activity.planAccountAliases);
    return entries.flatMap(([key, target]) => {
      const parsed = parsePlanAccountAliasKey(key);
      return parsed ? [{ key, target, ...parsed }] : [];
    }).sort((a, b) => a.provider.localeCompare(b.provider) || a.sourceId.localeCompare(b.sourceId) || a.authIndex.localeCompare(b.authIndex));
  });

  let pendingSave = Promise.resolve();
  const setAlias = (key: string, target: string | undefined) => {
    pendingSave = pendingSave.then(() => updateSettings((d) => {
      if (target === undefined) delete d.activity.planAccountAliases[key];
      else d.activity.planAccountAliases[key] = target;
    }));
  };

  return (
    <section class="card plans-links-card">
      <Show when={props.unmatched.length > 0}>
        <div class="plans-links-head">
          <h2 class="section-label">Unmatched ClickHouse accounts</h2>
          <p class="muted plans-links-help">
            Link each remote auth index to a local subscription account, ignore API keys or retired accounts, or update the source machine to export account links automatically.
          </p>
        </div>
        <div class="plans-links-list">
          <For each={props.unmatched}>
            {(item) => {
              const key = () => planAccountAliasKey(item.sourceId, item.provider, item.authIndex, item.accountKey);
              const sourceName = () => mask(item.sourceLabel ?? `Source ${shortId(item.sourceId)}`);
              const authText = () => mask(item.authIndex);
              const options = () => aliasOptions(props.accounts, item.provider, item.allowedAccountIds);
              return (
                <div class="plans-link-row">
                  <div class="plans-link-info">
                    <div class="plans-link-title">
                      <ProviderGlyph provider={item.provider} size="sm" />
                      <span>{providerLabel(item.provider)}</span>
                      <span class="plans-account">{sourceName()}</span>
                      <span class="plans-link-code" title={authText()}>{authText()}</span>
                      <Show when={item.accountKey}>
                        {(digest) => <span class="plans-link-code" title={digest()}>{shortId(digest())}</span>}
                      </Show>
                    </div>
                    <div class="plans-link-meta muted">
                      {plural(item.requests, 'request', 'requests')} · {reasonText[item.reason]}
                    </div>
                  </div>
                  <div class="plans-link-actions">
                    <Select
                      label={`Match ${providerLabel(item.provider)} ${authText()}`}
                      placeholder="Match or ignore…"
                      options={options()}
                      onChange={(target) => setAlias(key(), target)}
                    />
                  </div>
                </div>
              );
            }}
          </For>
        </div>
      </Show>

      <Show when={saved().length > 0}>
        <div class="plans-links-head" classList={{ 'plans-links-divider': props.unmatched.length > 0 }}>
          <h2 class="section-label">Saved account links</h2>
          <p class="muted plans-links-help">Manual links and ignored remote accounts applied on this device.</p>
        </div>
        <div class="plans-links-list">
          <For each={saved()}>
            {(item) => {
              const sourceName = () => mask(props.sourceLabels[item.sourceId] ?? `Source ${shortId(item.sourceId)}`);
              const authText = () => mask(item.authIndex);
              const options = () => aliasOptions(props.accounts, item.provider);
              const validTarget = () => (item.target === PLAN_ALIAS_IGNORE || accountById().has(item.target) ? item.target : undefined);
              return (
                <div class="plans-link-row">
                  <div class="plans-link-info">
                    <div class="plans-link-title">
                      <ProviderGlyph provider={item.provider} size="sm" />
                      <span>{providerLabel(item.provider)}</span>
                      <span class="plans-account">{sourceName()}</span>
                      <span class="plans-link-code" title={authText()}>{authText()}</span>
                      <Show when={item.accountKey}>
                        {(digest) => <span class="plans-link-code" title={digest()}>{shortId(digest())}</span>}
                      </Show>
                    </div>
                  </div>
                  <div class="plans-link-actions">
                    <Select
                      label={`Account link for ${providerLabel(item.provider)} ${authText()}`}
                      value={validTarget()}
                      placeholder="Removed account…"
                      options={options()}
                      onChange={(target) => setAlias(item.key, target)}
                    />
                    <button
                      class="btn ghost icon-btn"
                      type="button"
                      title="Remove saved link"
                      aria-label={`Remove saved link for ${authText()}`}
                      onClick={() => setAlias(item.key, undefined)}
                    >
                      <RotateCcw size={ICON_PX} />
                    </button>
                  </div>
                </div>
              );
            }}
          </For>
        </div>
      </Show>
    </section>
  );
}
