import FolderOpen from 'lucide-solid/icons/folder-open';
import { createEffect, createMemo, For, on, onCleanup, onMount } from 'solid-js';
import { Toggle } from '../components/ui';
import { logs, now, setLogs, settings, shownText, updateSettings } from '../store';
import { PageHeader } from '../components/PageHeader';
import { dateTimeFormat, DEFAULT_TIME_OPTIONS, formatDate } from '@shared/timeFormat';

const ICON_PX = 14;
/** Within this share of a screen from the bottom counts as following the tail. */
const FOLLOW_TAIL_SHARE = 0.25;

/** Proxy and supervisor output; the view fills the page height. */
export function Logs() {
  let logBox!: HTMLDivElement;
  let followTail = true;
  let scrollFrame: number | undefined;
  // Shared formatter across all rows; Solid's reference equality skips row updates unless the time zone changes.
  const timeFormat = createMemo(() => (now(), dateTimeFormat(DEFAULT_TIME_OPTIONS)));

  const scheduleScrollToBottom = () => {
    if (scrollFrame !== undefined) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = undefined;
      if (logBox && followTail) logBox.scrollTop = logBox.scrollHeight;
    });
  };

  onMount(() => {
    const onScroll = () => {
      if (!logBox) return;
      followTail = logBox.scrollHeight - logBox.scrollTop - logBox.clientHeight < logBox.clientHeight * FOLLOW_TAIL_SHARE;
    };
    logBox.addEventListener('scroll', onScroll, { passive: true });
    scheduleScrollToBottom();
    onCleanup(() => {
      logBox.removeEventListener('scroll', onScroll);
      if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
    });
  });

  // Follow the log tail unless the user scrolled up to read.
  createEffect(on(logs, () => {
    if (followTail) scheduleScrollToBottom();
  }, { defer: true }));

  return (
    <>
      <PageHeader>
        <div>
          <h1 class="dash-title">Logs</h1>
          <div class="dash-sub">Proxy output and supervisor events · {logs().length} {logs().length === 1 ? 'line' : 'lines'}</div>
        </div>
        <div class="dash-actions">
          <button class="btn ghost" onClick={() => void window.api.openPath('logs')}><FolderOpen size={ICON_PX} /> Open folder</button>
          <button class="btn ghost" onClick={() => void window.api.clearProxyLogs().then(() => { followTail = true; setLogs([]); })}>Clear</button>
        </div>
      </PageHeader>
      <div class="card card-wash recording-controls">
          <span class="secondary" title="Saves every request and response, prompts included, under the proxy folder's logs. Failed requests are saved either way. Files grow quickly; turn it off when done.">
            Record all requests
          </span>
          <Toggle
            label="Record all requests"
            value={settings().proxy.requestLog}
            onChange={(v) => void updateSettings((d) => void (d.proxy.requestLog = v))}
          />
      </div>
      <div class="log-view selectable" ref={logBox}>
        <For each={logs()} fallback={<div class="muted">No output yet.</div>}>
          {(l) => (
            <div class="log-entry" classList={{ 'log-err': l.stream === 'stderr', 'log-app': l.stream === 'app' }}>
              <span class="muted">{formatDate(timeFormat(), new Date(l.at))}</span>
              <span class="log-source">{l.stream}</span>
              <span>{shownText(l.text)}</span>
            </div>
          )}
        </For>
      </div>
    </>
  );
}
