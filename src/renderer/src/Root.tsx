import { createEffect, ErrorBoundary, Match, Show, Switch } from 'solid-js';
import { App } from './App';
import { TitleBar } from './components/TitleBar';
import { Notice } from './components/ui';
import { applyTheme, retryStartup, settings, shownText, storeStartup } from './store';
import { activeInstance, LOCAL_INSTANCE_LABEL, showInstance } from './lib/instances';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A failure (or a slow linked instance) in place of the app. Keeps the title bar: the window is frameless off macOS. */
function Failure(props: { title: string; message: string; action?: string; onAction?: () => void; tone?: 'error' | 'info' }) {
  // A failed startup never mounts App, which paints the theme.
  createEffect(() => applyTheme(settings().general.theme));
  return (
    <div class="shell">
      <TitleBar />
      <div class="boot-state">
        <Notice tone={props.tone ?? 'error'} class="boot-notice">
          <span class="spacer" role={props.tone === 'info' ? 'status' : 'alert'}>{props.title}{props.message ? `: ${shownText(props.message)}` : ''}</span>
          <Show when={props.action}>{(label) => <button type="button" class="btn" onClick={() => props.onAction?.()}>{label()}</button>}</Show>
          {/* A linked instance that is down must not trap the window on it. */}
          <Show when={activeInstance()}>
            <button type="button" class="btn" onClick={() => void showInstance(null)}>Show {LOCAL_INSTANCE_LABEL}</button>
          </Show>
        </Notice>
      </div>
    </div>
  );
}

/** Mounts at once. Shows nothing while startup reads run, so the first frame keeps the window's theme colour. */
export function Root() {
  let reportedReady = false;
  createEffect(() => {
    if (reportedReady || storeStartup().status === 'loading') return;
    reportedReady = true;
    // Wait two frames so the rendered shell or failure view has painted before main reveals the window.
    requestAnimationFrame(() => requestAnimationFrame(() => window.api.appReady()));
  });
  const startupError = () => {
    const startup = storeStartup();
    return startup.status === 'error' ? startup : undefined;
  };
  return (
    <ErrorBoundary
      fallback={(error) => {
        // Caught errors still reach the console and pnpm smoke as uncaught.
        reportError(error);
        return <Failure title="Spillway stopped rendering" message={errorText(error)} action="Reload" onAction={() => location.reload()} />;
      }}
    >
      <Switch>
        <Match when={storeStartup().status === 'ready'}><App /></Match>
        <Match when={startupError()}>
          {(error) => <Failure title="Spillway couldn't start" message={error().message} action="Retry" onAction={() => void retryStartup()} />}
        </Match>
        {/* An unreachable host can hold the startup reads for minutes; keep the way back visible meanwhile. */}
        <Match when={storeStartup().status === 'loading' && activeInstance()}>
          {(remote) => <Failure tone="info" title={`Connecting to ${remote().label}…`} message="" />}
        </Match>
      </Switch>
    </ErrorBoundary>
  );
}
