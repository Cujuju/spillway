import RotateCcw from 'lucide-solid/icons/rotate-ccw';
import { For, Show } from 'solid-js';
import { earlyResetRecoveryText } from '@shared/earlyResets';
import { providerLabel } from '@shared/trayValues';
import { compactDuration } from '../lib/format';
import { providerVar } from '../lib/providers';

/** Icon size matching the compact Early reset pill label. */
const EARLY_ICON_PX = 12;

export interface EarlyResetBannerItem {
  provider: string;
  accountLabel?: string;
  label: string;
  aheadByMs: number;
  previousUsedPercent?: number;
  newUsedPercent?: number;
}

/** Dismissible banner listing active early resets as a scannable bullet list. */
export function EarlyResetBanner(props: {
  items: readonly EarlyResetBannerItem[];
  onDismiss: () => void;
  class?: string;
  dismissClass?: string;
}) {
  return (
    <Show when={props.items.length > 0}>
      <div class={props.class ? `notice early-notice ${props.class}` : 'notice early-notice'} role="status">
        <div class="early-notice-head">
          <span class="early-badge">
            <RotateCcw size={EARLY_ICON_PX} aria-hidden="true" />
            {props.items.length === 1 ? 'Early reset' : 'Early resets'}
          </span>
          <button
            type="button"
            class={props.dismissClass ? `early-notice-dismiss ${props.dismissClass}` : 'early-notice-dismiss'}
            onClick={() => props.onDismiss()}
          >
            Dismiss
          </button>
        </div>
        <ul class="early-notice-list" role="list">
          <For each={props.items}>
            {(item) => {
              const recovery = () => earlyResetRecoveryText(item.previousUsedPercent, item.newUsedPercent);
              return (
                <li class="early-notice-item">
                  <span class="early-notice-bullet" aria-hidden="true" style={{ background: providerVar(item.provider) }} />
                  <span class="early-notice-target">
                    <span class="early-notice-provider">{providerLabel(item.provider)}</span>{' '}
                    <span class="early-notice-window">{item.accountLabel ? `${item.accountLabel} · ${item.label}` : item.label}</span>
                  </span>{' '}
                  <span class="early-notice-ahead">
                    <Show when={recovery()}>{(text) => <>{text()} · </>}</Show>
                    {compactDuration(item.aheadByMs)} early
                  </span>
                </li>
              );
            }}
          </For>
        </ul>
      </div>
    </Show>
  );
}
