/**
 * Signs and publishes updates from this machine (docs/releasing.md):
 *   pnpm release keygen | nightly [--dry-run] | promote <version> [--dry-run]
 * The private key stays outside the repo: $SPILLWAY_UPDATE_KEY or ~/.config/spillway/update_key.
 */
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promoteScreenshots } from '@cujuju/electron-demo-screenshots';
import { runReleaseCli } from '@cujuju/electron-updates/node';
import { appVersion } from '../appVersion.ts';
import { APP_NAME } from '../src/shared/app.ts';
import { UPDATE_REPO, UPDATE_SIGNATURE_CONTEXT } from '../src/shared/updateFeed.ts';
import { capture } from './demo/screenshots.mts';
import { assertReleaseSiblings, ensureNightlyRelease, installerFiles, linuxHeadlessFiles, RELEASE_ARCHS, releaseDetails, updateSource } from './releaseShared.mts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Nightlies ship the proxy and toolkit from these siblings; they must match their latest pushed commit. */
if (process.argv[2] === 'nightly') {
  assertReleaseSiblings();
  const git = (args: string[]) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
  git(['fetch', '--tags', 'origin']);
  if (git(['status', '--porcelain', '--untracked-files=no']) || !git(['branch', '-r', '--contains', 'HEAD'])) throw new Error('Release a clean, pushed commit.');
  ensureNightlyRelease(releaseDetails(), process.argv.includes('--dry-run'));
}

await promoteScreenshots({ root: ROOT, repo: UPDATE_REPO, capture });

await runReleaseCli({
  appName: APP_NAME,
  repo: UPDATE_REPO,
  tagSourceCommit: true,
  signatureContext: UPDATE_SIGNATURE_CONTEXT,
  dist: path.join(ROOT, 'dist'),
  publicKeyFile: path.join(ROOT, 'resources', 'update-public-key.pem'),
  keyFile: process.env.SPILLWAY_UPDATE_KEY || path.join(os.homedir(), '.config', 'spillway', 'update_key'),
  version: () => appVersion(ROOT),
  archs: RELEASE_ARCHS,
  updateSource,
  // Linux ships headless tarball + signed manifest; Mac DMG/ZIP accompany local nightlies.
  extraFiles: (platform, v) => {
    if (platform === 'linux') return linuxHeadlessFiles();
    return platform === 'darwin' && !process.env.SPILLWAY_UPDATE_ONLY ? installerFiles(platform, v) : [];
  },
});
