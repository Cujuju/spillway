import { HoverTip } from './ChartTip';
import { Show, type JSX } from 'solid-js';
import { requestSpeed } from '../lib/streamSpeed';
import { SpeedValue } from './SpeedValue';
import { tokenCost, uncachedInputTokens } from '@shared/modelPrices';
import { transportRows } from '@shared/activityTransport';
import type { ActivityEvent, StoredActivityEvent } from '@shared/types';
import { conversationLabel, conversationName } from '../lib/conversationNames';
import { msDuration, usd } from '../lib/format';
import { workspaceLabel, type SortKey } from '../lib/requestSort';
import { MoveConversation } from './MoveConversation';
import { TokenCell } from './TokenCell';
import { ProviderGlyph } from './ui';
import { appLocale } from '@shared/timeFormat';

let cachedLocale = '';
let cachedTimeFormat: Intl.DateTimeFormat | null = null;
const formatTime = (at: string): string => {
  const locale = appLocale();
  if (!cachedTimeFormat || cachedLocale !== locale) {
    cachedLocale = locale;
    cachedTimeFormat = new Intl.DateTimeFormat(appLocale(), { timeStyle: 'medium' });
  }
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? cachedTimeFormat.format(ms) : '—';
};

const requestCost = (e: ActivityEvent) => {
  const cost = tokenCost(e.provider, e.effectiveModel ?? e.model, e.at, e);
  return cost ? usd(cost.usd) : '—';
};

export interface RequestCellProps {
  e: StoredActivityEvent;
  account: (authIndex: string | null) => string;
  inspecting: boolean;
  onInspect: () => void;
}

/** Each column's cell, one `<td>`. */
export const REQUEST_CELLS: Record<SortKey, (props: RequestCellProps) => JSX.Element> = {
  time: (props) => <td class="tabular"><button class="sort-btn" type="button" title="Inspect request and response" aria-expanded={props.inspecting} onClick={() => props.onInspect()}>{formatTime(props.e.at)}</button></td>,
  account: (props) => (
    <td class="fill">
      <HoverTip title="Request account" layout="block" rows={[
        { label: 'Account', value: props.account(props.e.authIndex) },
        ...(props.e.model ? [{ label: 'Model', value: props.e.model }] : []),
        { label: 'Effective model', value: props.e.effectiveModel ?? 'Unknown' },
        { label: 'Effective effort', value: props.e.reasoningEffort ?? 'Unknown' },
      ]}>
      <div class="cell-name">
        <ProviderGlyph provider={props.e.provider} size="sm" />
        <span>{props.account(props.e.authIndex)} <span class="muted">· {props.e.model || '—'}</span></span>
      </div></HoverTip>
    </td>
  ),
  effort: (props) => <td>{props.e.reasoningEffort ?? <span class="muted">Unknown</span>}</td>,
  conversation: (props) => (
    <td class="fill conversation-cell">
      <Show when={props.e.sessionId} fallback={<span class="muted">—</span>}>
        <div class="cell-name">
          <HoverTip title="Conversation" class="conversation-name-tip" rows={[
            ...(conversationName(props.e.sessionId!) ? [{ label: 'Name', value: conversationName(props.e.sessionId!)! }] : []),
            { label: 'ID', value: props.e.sessionId! },
            ...(props.e.parentSessionId ? [{ label: 'Parent', value: props.e.parentSessionId }] : []),
          ]}><span class="conversation-name">{conversationLabel(props.e.sessionId)}</span></HoverTip>
          <Show when={props.e.movedFrom}>
            {(from) => <HoverTip title="Conversation moved" class="conversation-moved-tip" rows={[
              { label: 'From', value: props.account(from()) },
              { label: 'To', value: props.account(props.e.authIndex) },
              { label: 'Prompt cache', value: 'Started over' },
            ]}><span class="badge amber">moved</span></HoverTip>}
          </Show>
          <MoveConversation e={props.e} account={props.account} />
        </div>
      </Show>
    </td>
  ),
  project: (props) => (
    <td class="fill project-cell">
      <Show when={props.e.workspace} fallback={<span class="muted">—</span>}>
        {(uri) => <HoverTip title="Project" class="conversation-name-tip" rows={[{ label: 'Workspace', value: uri() }]}><span class="conversation-name">{workspaceLabel(uri())}</span></HoverTip>}
      </Show>
    </td>
  ),
  client: (props) => (
    <td class="fill client-cell">
      <HoverTip title="Request client" rows={[
        ...(props.e.client ? [{ label: 'Client', value: props.e.client }] : []),
        ...(props.e.userAgent ? [{ label: 'User-Agent', value: props.e.userAgent }] : []),
      ]}>
      <Show when={props.e.client} fallback={<span class="muted">—</span>}>{(name) => name()}</Show></HoverTip>
    </td>
  ),
  result: (props) => (
    <td>
      <HoverTip title="Attempt transport" rows={transportRows(props.e)} focusable note="Observed per attempt. Unknown means unrecorded; prompts and response bodies are not required. Rejected client upgrades before model execution are not included.">
      <Show when={props.e.failed} fallback={<span class="badge green">OK</span>}>
        <span class="badge red">{props.e.statusCode ?? 'Failed'}</span>
      </Show></HoverTip>
    </td>
  ),
  input: (props) => <TokenCell v={uncachedInputTokens(props.e.provider, props.e)} />,
  output: (props) => <TokenCell v={props.e.outputTokens} />,
  cacheRead: (props) => <TokenCell v={props.e.cachedTokens} />,
  cacheWrite: (props) => <TokenCell v={props.e.cacheWriteTokens} provider={props.e.provider} />,
  cost: (props) => <td class="tabular num">{requestCost(props.e)}</td>,
  firstToken: (props) => <td class="tabular num">{msDuration(props.e.ttftMs)}</td>,
  totalTime: (props) => <td class="tabular num">{msDuration(props.e.latencyMs)}</td>,
  speed: (props) => <td class="tabular num"><SpeedValue speed={requestSpeed(props.e)} /></td>,
};
