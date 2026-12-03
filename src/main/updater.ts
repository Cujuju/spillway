/**
 * Stable or nightly updates from UPDATE_REPO (@cujuju/electron-updates), verified with the built-in Ed25519 key.
 * Same path on every OS; downloads and installs follow the user's update settings.
 */
import { app, net } from 'electron';
import { createUpdater } from '@cujuju/electron-updates';
import { APP_NAME } from '@shared/app';
import { UPDATE_REPO, UPDATE_SIGNATURE_CONTEXT } from '@shared/updateFeed';
import { appPaths } from './paths';
import { armProxyHandoff } from './quit';
import { getSettings } from './settingsStore';

export const installsOnQuit = () => getSettings().updates.autoInstall === 'restart';

const rawUpdates = createUpdater({
  app,
  appName: APP_NAME,
  repo: UPDATE_REPO,
  publicKey: __UPDATE_PUBLIC_KEY__,
  signatureContext: UPDATE_SIGNATURE_CONTEXT,
  channel: () => getSettings().updates.channel,
  autoDownload: () => getSettings().updates.autoInstall !== 'off',
  installOnQuit: installsOnQuit,
  dir: appPaths.updatesDir,
  fetch: (url, init) => net.fetch(url, init),
});

export const updates = {
  ...rawUpdates,
  /** Quits and installs a staged update, handing off the running proxy across the restart. */
  quitAndInstall(): void {
    const status = rawUpdates.status();
    // Matches @cujuju/electron-updates offChannel(): never arm handoff when quitAndInstall is a no-op.
    if (status.state !== 'ready' || (status.nightly && getSettings().updates.channel === 'stable')) return;
    armProxyHandoff();
    rawUpdates.quitAndInstall();
  },
};
