import { Match, Switch } from 'solid-js';
import type { ProxyState } from '@shared/types';
import { setPage, shownText, usageError } from '../store';
import { Notice } from './ui';

export function DashboardProxyNotice(props: { state: ProxyState }) {
  return (
    <Switch>
      <Match when={props.state === 'missing-binary'}>
        <Notice tone="error">
          The proxy executable was not found. Set its path on the Proxy page.
          <button class="btn" onClick={() => setPage('proxy')}>Open Proxy</button>
        </Notice>
      </Match>
      <Match when={props.state !== 'running'}>
        <Notice>
          <span class="spacer">The proxy is {props.state}. Usage updates resume when it runs.</span>
          <button class="btn" disabled={props.state === 'starting'} onClick={() => void window.api.proxyStart()}>Start proxy</button>
        </Notice>
      </Match>
      <Match when={usageError()}>
        <Notice tone="error">Usage lookup failed: {shownText(usageError()!)}</Notice>
      </Match>
    </Switch>
  );
}
