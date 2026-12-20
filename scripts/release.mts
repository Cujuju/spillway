/**
 * Signs and publishes updates from this machine (docs/releasing.md):
 *   pnpm release keygen | nightly [--dry-run] | promote <version> [--dry-run]
 * The private key stays outside the repo: $SPILLWAY_UPDATE_KEY or ~/.config/spillway/update_key.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promoteScreenshots } from '@cujuju/electron-demo-screenshots';
import { runReleaseCli } from '@cujuju/electron-updates/node';
import { appVersion } from '../appVersion.ts';
import { headlessManifestName, headlessTarballName, parseHeadlessManifest, verifyHeadlessManifest } from '../src/main/headlessUpdateManifest.ts';
import { APP_NAME } from '../src/shared/app.ts';
import { UPDATE_REPO, UPDATE_SIGNATURE_CONTEXT } from '../src/shared/updateFeed.ts';
import { capture } from './demo/screenshots.mts';
import { assertReleaseSiblings, ensureNightlyRelease, installerFiles, RELEASE_ARCHS, releaseDetails, updateSource } from './releaseShared.mts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const PUBLIC_KEY_FILE = path.join(ROOT, 'resources', 'update-public-key.pem');

async function validateLinuxHeadlessFiles(version: string): Promise<string[]> {
  const files: string[] = [];
  for (const arch of RELEASE_ARCHS.linux) {
    const asset = headlessTarballName(arch);
    const manifestFile = headlessManifestName(arch);
    const tarball = path.join(DIST, asset);
    const manifestPath = path.join(DIST, manifestFile);
    for (const file of [tarball, manifestPath]) {
      if (!existsSync(file)) throw new Error(`Missing ${file}. Run pnpm package:headless with SPILLWAY_UPDATE_KEY set.`);
    }
    const manifest = parseHeadlessManifest(readFileSync(manifestPath, 'utf8'));
    if (manifest.version !== version || manifest.tag !== `v${version}` || manifest.asset !== asset) {
      throw new Error(`${manifestFile} must describe ${asset} for v${version}`);
    }
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(tarball)) hash.update(chunk);
    if (manifest.sha256 !== hash.digest('hex')) throw new Error(`${manifestFile} SHA-256 does not match ${asset}`);
    if (!verifyHeadlessManifest(manifest, readFileSync(PUBLIC_KEY_FILE, 'utf8'))) {
      throw new Error(`${manifestFile} has an invalid update signature`);
    }
    files.push(asset, manifestFile);
  }
  return files;
}

let headlessFiles: string[] = [];
/** Nightlies ship the proxy and toolkit from these siblings; they must match their latest pushed commit. */
if (process.argv[2] === 'nightly') {
  assertReleaseSiblings();
  const git = (args: string[]) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
  git(['fetch', '--tags', 'origin']);
  if (git(['status', '--porcelain', '--untracked-files=no']) || !git(['branch', '-r', '--contains', 'HEAD'])) throw new Error('Release a clean, pushed commit.');
  const release = releaseDetails();
  if (process.platform === 'linux') headlessFiles = await validateLinuxHeadlessFiles(release.version);
  ensureNightlyRelease(release, process.argv.includes('--dry-run'));
}

await promoteScreenshots({ root: ROOT, repo: UPDATE_REPO, capture });

await runReleaseCli({
  appName: APP_NAME,
  repo: UPDATE_REPO,
  tagSourceCommit: true,
  signatureContext: UPDATE_SIGNATURE_CONTEXT,
  dist: DIST,
  publicKeyFile: PUBLIC_KEY_FILE,
  keyFile: process.env.SPILLWAY_UPDATE_KEY || path.join(os.homedir(), '.config', 'spillway', 'update_key'),
  version: () => appVersion(ROOT),
  archs: RELEASE_ARCHS,
  updateSource,
  // Linux ships headless tarball + signed manifest; Mac DMG/ZIP accompany local nightlies.
  extraFiles: (platform, v) => {
    if (platform === 'linux') return headlessFiles;
    return platform === 'darwin' && !process.env.SPILLWAY_UPDATE_ONLY ? installerFiles(platform, v) : [];
  },
});
