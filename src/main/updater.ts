/**
 * Stable or nightly updates from UPDATE_REPO (@cujuju/electron-updates), verified with the built-in Ed25519 key.
 * Same path on every OS; downloads and installs follow the user's update settings.
 */
import { EventEmitter } from 'node:events';
import { app, net } from 'electron';
import { createUpdater } from '@cujuju/electron-updates';
import { APP_NAME } from '@shared/app';
import type { UpdateStatus } from '@shared/types';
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

const events = new EventEmitter<{ status: [UpdateStatus]; found: [string] }>();
/** Set once a quit that installs and reopens begins; the toolkit reports no such state. */
let installing: UpdateStatus | null = null;
rawUpdates.on('found', (version) => events.emit('found', version));
rawUpdates.on('status', (status) => {
  installing = null;
  events.emit('status', status);
});

/** Tells every page showing this Spillway, linked ones included, before the quit cuts them off. */
function reportInstalling(): void {
  const status = rawUpdates.status();
  if (status.state !== 'ready') return;
  installing = { state: 'installing', from: app.getVersion(), version: status.version, nightly: status.nightly };
  events.emit('status', installing);
}

export const updates = {
  ...rawUpdates,
  on: events.on.bind(events),
  off: events.off.bind(events),
  status: (): UpdateStatus => installing ?? rawUpdates.status(),
  /** Installs a staged update at the next quit; `relaunch` reopens the app after. */
  installOnQuit(relaunch: boolean): void {
    if (relaunch) reportInstalling();
    rawUpdates.installOnQuit(relaunch);
  },
  /** Quits and installs a staged update, handing off the running proxy across the restart. */
  quitAndInstall(): void {
    const status = rawUpdates.status();
    // Matches @cujuju/electron-updates offChannel(): never arm handoff when quitAndInstall is a no-op.
    if (status.state !== 'ready' || (status.nightly && getSettings().updates.channel === 'stable')) return;
    armProxyHandoff();
    reportInstalling();
    rawUpdates.quitAndInstall();
  },
};
