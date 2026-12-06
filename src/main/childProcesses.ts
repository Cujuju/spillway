import { app, type WebContents } from 'electron';

/** Chromium's service name for the network service utility process. */
export const NETWORK_SERVICE = 'network.mojom.NetworkService';
/** How often an in-flight document load checks the network service; a restart costs about a second natively. */
export const NETWORK_SERVICE_CHECK_MS = 1_000;

const networkServicePid = (): number | null => app.getAppMetrics().find((m) => m.serviceName === NETWORK_SERVICE)?.pid ?? null;

/**
 * Logs helper deaths and restarts page loads lost with the network service. Chromium drops a pending navigation,
 * even file://, without did-fail-load or did-stop-loading, leaving about:blank.
 */
export function watchChildProcesses(): void {
  app.on('child-process-gone', (_event, { type, reason, exitCode, serviceName, name }) => {
    if (reason !== 'clean-exit') console.error(`[app] ${type} process gone (reason=${reason}, exitCode=${exitCode}, service=${serviceName ?? name ?? 'none'})`);
  });
  // A service exiting before the browser connects (Chromium's 15 s no-connection exit) emits no child-process-gone.
  // A new service pid means the old one is gone.
  const unfinished = new Map<WebContents, { url: string; servicePid: number | null }>();
  let timer: ReturnType<typeof setInterval> | undefined;
  const check = () => {
    const pid = networkServicePid();
    for (const [contents, load] of unfinished) {
      if (pid === null || pid === load.servicePid) continue;
      // Not yet launched when the load started: the load waits on this first one.
      if (load.servicePid === null) { load.servicePid = pid; continue; }
      console.warn(`[app] network service replaced during a page load; restarting ${load.url}`);
      load.servicePid = pid;
      // A failure here reaches did-fail-load, which window.ts already handles.
      void contents.loadURL(load.url).catch(() => {});
    }
  };
  const stop = (contents: WebContents) => {
    unfinished.delete(contents);
    if (unfinished.size) return;
    clearInterval(timer);
    timer = undefined;
  };
  app.on('web-contents-created', (_event, contents) => {
    contents.on('did-start-navigation', ({ url, isMainFrame, isSameDocument }) => {
      if (!isMainFrame || isSameDocument) return;
      unfinished.set(contents, { url, servicePid: networkServicePid() });
      timer ??= setInterval(check, NETWORK_SERVICE_CHECK_MS);
    });
    // Loading stops once finished or failed; a superseding load keeps it loading.
    contents.on('did-stop-loading', () => stop(contents));
    contents.once('destroyed', () => stop(contents));
  });
}
