import { app, webContents, type WebContents } from 'electron';

/** Chromium's service name for the network service utility process. */
export const NETWORK_SERVICE = 'network.mojom.NetworkService';

/**
 * Logs helper deaths and restarts page loads lost with the network service. Chromium drops a pending navigation,
 * even file://, without did-fail-load or did-stop-loading, leaving about:blank.
 */
export function watchChildProcesses(): void {
  // From a document load's start until loading stops; a superseding load keeps it loading.
  const unfinished = new WeakMap<WebContents, string>();
  app.on('web-contents-created', (_event, contents) => {
    contents.on('did-start-navigation', ({ url, isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) unfinished.set(contents, url);
    });
    contents.on('did-stop-loading', () => unfinished.delete(contents));
  });
  app.on('child-process-gone', (_event, { type, reason, exitCode, serviceName, name }) => {
    if (reason !== 'clean-exit') console.error(`[app] ${type} process gone (reason=${reason}, exitCode=${exitCode}, service=${serviceName ?? name ?? 'none'})`);
    if (serviceName !== NETWORK_SERVICE) return;
    for (const contents of webContents.getAllWebContents()) {
      const url = unfinished.get(contents);
      if (!url || contents.isDestroyed()) continue;
      console.warn(`[app] network service gone (reason=${reason}) during a page load; restarting ${url}`);
      // A failure here reaches did-fail-load, which window.ts already handles.
      void contents.loadURL(url).catch(() => {});
    }
  });
}
