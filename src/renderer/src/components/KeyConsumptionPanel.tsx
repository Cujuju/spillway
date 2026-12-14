import X from 'lucide-solid/icons/x';
import { createMemo, Show } from 'solid-js';
import { appLocale } from '@shared/timeFormat';
import type { Credential } from '@shared/types';
import { axisLabel, bucketTitle } from '../lib/activityRange';
import { compactNumber } from '../lib/format';
import { createKeyConsumption, KEY_CONSUMPTION_DAYS } from '../lib/keyConsumption';
import { activityBucketStatus } from '../store';
import { costText } from './activityFormat';
import { TrendChart } from './TrendChart';
import { ProviderGlyph } from './ui';

const ICON_PX = 14;
const DAY = 'day';
const count = (n: number) => n.toLocaleString(appLocale());
const EMPTY_MESSAGES = {
  loading: 'Loading recorded usage…',
  ready: 'No usage recorded for this key in this period.',
  unavailable: 'Recorded usage is temporarily unavailable.',
};

export function KeyConsumptionPanel(props: { credential: Credential; onClose?: () => void }) {
  const days = createKeyConsumption(() => props.credential.authIndex);
  const total = createMemo(() => days().reduce((t, { summary: s }) => ({
    tokens: t.tokens + s.totalTokens, requests: t.requests + s.requests,
    costUsd: t.costUsd + s.costUsd, unpricedRequests: t.unpricedRequests + s.unpricedRequests,
  }), { tokens: 0, requests: 0, costUsd: 0, unpricedRequests: 0 }));
  const points = createMemo(() => days().map(({ start, summary }) => ({ start, value: summary.totalTokens })));
  const pointTitle = (i: number) => bucketTitle(days()[i]!.start, days()[i]!.end, DAY);
  const tooltip = (i: number) => {
    const s = days()[i]!.summary;
    return { title: pointTitle(i), rows: [
      { label: 'Tokens', value: count(s.totalTokens) },
      { label: 'Requests', value: count(s.requests) },
      { label: 'Estimated cost', value: costText(s) },
    ] };
  };

  return (
    <section class="summary key-consumption" aria-label="Key consumption">
      <div class="key-consumption-head">
        <h2>Key consumption</h2>
        <span class="account-focus">
          <ProviderGlyph provider={props.credential.provider} size="sm" />
          <span class="truncate" title={props.credential.label}>{props.credential.label}</span>
          <Show when={props.onClose}>
            {(close) => (
              <button class="btn ghost icon-btn" onClick={() => close()()} title="Back to the pool chart" aria-label="Back to the pool chart">
                <X size={ICON_PX} />
              </button>
            )}
          </Show>
        </span>
      </div>
      <div class="key-consumption-totals muted">
        Last {KEY_CONSUMPTION_DAYS} days
        <Show when={total().requests > 0}>
          {' · '}{count(total().tokens)} tokens{' · '}{count(total().requests)} requests{' · '}
          <span title="Estimated at list prices for requests with known pricing">Estimated cost {costText(total())}</span>
        </Show>
      </div>
      <Show when={total().requests > 0} fallback={<div class="muted key-consumption-empty" role="status">{EMPTY_MESSAGES[activityBucketStatus()]}</div>}>
        <TrendChart kind="bar" ariaLabel="Daily API key tokens" points={points()} yLabel={compactNumber}
          xLabel={(t) => axisLabel(t, DAY)} pointTitle={pointTitle} tooltip={tooltip} />
      </Show>
    </section>
  );
}
