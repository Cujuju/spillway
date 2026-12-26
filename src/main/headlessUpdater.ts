import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  accessSync, constants as fsConstants, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync,
  readdirSync, realpathSync, renameSync, rmSync, symlinkSync,
} from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { AppSettings } from '@shared/settingsSchema';
import type { UpdateStatus } from '@shared/types';
import { UPDATE_REPO, UPDATE_SIGNATURE_CONTEXT, type UpdateChannel } from '@shared/updateFeed';
import {
  compareVersions, headlessManifestName, headlessTarballName, parseHeadlessManifest,
  signHeadlessManifest, tagVersion, verifyHeadlessManifest, type HeadlessUpdateManifest,
} from './headlessUpdateManifest';
import { nextInstallAt } from './updateSchedule';

export {
  headlessManifestName, headlessTarballName, signHeadlessManifest, verifyHeadlessManifest,
  type HeadlessUpdateManifest,
};

const execFileAsync = promisify(execFile);
const GITHUB_API = 'https://api.github.com';
const GITHUB_JSON = { accept: 'application/vnd.github+json', 'user-agent': 'spillway-headless-updater' };
const NIGHTLY_LOOKBACK = 30;
const HTTP_NOT_FOUND = 404;
const AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const STARTUP_CHECK_DELAY_MS = 60_000;
const TAR_LISTING_OPTIONS = { maxBuffer: 16 * 1024 * 1024 };
const LAUNCHER = 'bin/spillway-headless';
const MANAGED_LAYOUT_ERROR =
  'Self-update requires the packaged headless layout (<installRoot>/releases/<version> and <installRoot>/current).';

export interface ManagedInstallLayout {
  installRoot: string;
  releasesDir: string;
  currentLink: string;
  currentReleaseDir: string;
}

export interface HeadlessUpdaterDeps {
  repo?: string;
  publicKey: string;
  signatureContext?: string;
  channel: () => UpdateChannel;
  currentVersion: () => string;
  updatesDir: string;
  appRoot: string;
  arch?: string;
  installSettings?: () => Pick<AppSettings['updates'], 'autoInstall' | 'installMinute'>;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  onInstallRestart: () => void | Promise<void>;
}

interface GitHubRelease {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: { name?: unknown; browser_download_url?: unknown }[];
}

interface ParsedRelease {
  version: string;
  tag: string;
  prerelease: boolean;
  assets: Map<string, string>;
}

interface FoundHeadlessUpdate {
  release: ParsedRelease;
  manifest: HeadlessUpdateManifest;
  assetUrl: string;
}

const describe = (err: unknown): string => String((err as Error)?.message ?? err).split('\n')[0] ?? '';

/** Detects `<installRoot>/releases/<ver>` + `<installRoot>/current` symlink; null for non-managed checkouts. */
export function detectManagedLayout(appRoot: string): ManagedInstallLayout | null {
  let realAppRoot: string;
  try { realAppRoot = realpathSync(appRoot); } catch { return null; }
  const releasesDir = path.dirname(realAppRoot);
  if (path.basename(releasesDir) !== 'releases') return null;
  const installRoot = path.dirname(releasesDir);
  const currentLink = path.join(installRoot, 'current');
  try { if (!lstatSync(currentLink).isSymbolicLink()) return null; } catch { return null; }
  return { installRoot, releasesDir, currentLink, currentReleaseDir: realAppRoot };
}

/** Rejects empty, absolute, backslash, NUL, or `..` tar entry paths before extraction. */
export function validateTarEntries(entries: string[]): void {
  if (!entries.some(Boolean)) throw new Error('Update archive is empty');
  for (const raw of entries) {
    const entry = raw.replace(/\r$/, '');
    if (!entry) continue;
    if (entry.includes('\0') || entry.includes('\\')) throw new Error(`Unsafe tar entry path: ${entry}`);
    if (entry.startsWith('/') || /^[A-Za-z]:/.test(entry)) throw new Error(`Absolute tar entry path: ${entry}`);
    if (entry.split('/').filter(Boolean).some((s) => s === '..')) throw new Error(`Path traversal in tar entry: ${entry}`);
  }
}

function toRelease(r: GitHubRelease): ParsedRelease | null {
  const tag = typeof r.tag_name === 'string' ? r.tag_name : '';
  const version = tagVersion(tag);
  if (!version || r.draft === true) return null;
  const assets = new Map<string, string>();
  for (const a of r.assets ?? []) {
    if (typeof a.name === 'string' && typeof a.browser_download_url === 'string') assets.set(a.name, a.browser_download_url);
  }
  return { version, tag, prerelease: r.prerelease === true, assets };
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file).on('data', (c) => hash.update(c)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });
}

function verifyExtractedTree(rootDir: string): void {
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      const stat = lstatSync(full);
      if (stat.isDirectory()) stack.push(full);
      else if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Unsupported tar entry type: ${entry}`);
    }
  }
}

async function extractTarballSafely(tarball: string, releasesDir: string, version: string): Promise<string> {
  const { stdout: entries } = await execFileAsync('tar', ['-tzf', tarball], TAR_LISTING_OPTIONS);
  validateTarEntries(entries.trimEnd().split('\n'));
  const { stdout: details } = await execFileAsync('tar', ['-tvzf', tarball], TAR_LISTING_OPTIONS);
  // GNU tar and bsdtar start each verbose entry with its type and permissions.
  if (details.trimEnd().split('\n').some((line) => !/^[-d][rwxstST-]{9}\s/.test(line))) {
    throw new Error('Update archive contains an unsupported tar entry type');
  }
  const staging = path.join(releasesDir, `.staging-${version}-${randomBytes(4).toString('hex')}`);
  const targetDir = path.join(releasesDir, `v${version}`);
  mkdirSync(staging, { recursive: true });
  try {
    await execFileAsync('tar', ['-xzf', tarball, '-C', staging]);
    verifyExtractedTree(staging);
    const top = readdirSync(staging);
    const extractedRoot = top.length === 1 && lstatSync(path.join(staging, top[0]!)).isDirectory()
      ? path.join(staging, top[0]!) : staging;
    for (const required of [LAUNCHER, 'out/headless/index.js']) {
      const filePath = path.join(extractedRoot, required);
      const stat = lstatSync(filePath, { throwIfNoEntry: false });
      if (!stat?.isFile()) {
        throw new Error(`Update archive is missing required file: ${required}`);
      }
      if (required === LAUNCHER && process.platform !== 'win32') {
        try { accessSync(filePath, fsConstants.X_OK); }
        catch { throw new Error(`Update archive launcher is not executable: ${required}`); }
      }
    }
    if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true });
    renameSync(extractedRoot, targetDir);
    return targetDir;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function swapCurrentSymlink(layout: ManagedInstallLayout, version: string): void {
  const tempLink = path.join(layout.installRoot, `.current.next.${randomBytes(4).toString('hex')}`);
  const relTarget = path.join('releases', `v${version}`);
  try {
    if (process.platform === 'win32') {
      try { symlinkSync(relTarget, tempLink, 'dir'); } catch { symlinkSync(path.join(layout.installRoot, relTarget), tempLink, 'junction'); }
      try { renameSync(tempLink, layout.currentLink); } catch { rmSync(layout.currentLink, { recursive: true, force: true }); renameSync(tempLink, layout.currentLink); }
    } else {
      symlinkSync(relTarget, tempLink);
      renameSync(tempLink, layout.currentLink);
    }
  } catch (err) {
    rmSync(tempLink, { recursive: true, force: true });
    throw err;
  }
}

/** Deletes old releases, keeping the current one and the running one, which still loads its files and serves as the rollback. */
async function pruneReleases(layout: ManagedInstallLayout): Promise<void> {
  const keep = [layout.currentReleaseDir, realpathSync(layout.currentLink)];
  for (const entry of readdirSync(layout.releasesDir, { withFileTypes: true })) {
    const dir = path.join(layout.releasesDir, entry.name);
    // isDirectory() is false for a symlink, so nothing outside the releases folder is reached.
    if (!entry.isDirectory() || !tagVersion(entry.name) || keep.includes(dir)) continue;
    await rm(dir, { recursive: true, force: true }).catch((err) => console.error(`[updates] could not delete old release ${dir}:`, err));
  }
}

/** Pure-Node signed tarball updater for packaged headless Linux Spillway installs. */
export function createHeadlessUpdater(deps: HeadlessUpdaterDeps) {
  const events = new EventEmitter<{ status: [UpdateStatus]; found: [string] }>();
  const repo = deps.repo ?? UPDATE_REPO;
  const signatureContext = deps.signatureContext ?? UPDATE_SIGNATURE_CONTEXT;
  const arch = deps.arch ?? process.arch;
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const unavailable = !deps.publicKey.trim() ? 'This build has no update public key, so it cannot verify updates.' : null;

  let status: UpdateStatus = unavailable ? { state: 'unavailable', reason: unavailable } : { state: 'idle' };
  let found: FoundHeadlessUpdate | null = null;
  let stagedTarball: string | null = null;
  let timer: NodeJS.Timeout | null = null;
  let installTimer: NodeJS.Timeout | undefined;
  let installation: Promise<void> | null = null;
  let shuttingDown = false;
  let announced: string | null = null;

  const set = (next: UpdateStatus): void => {
    if (next.state !== 'ready') clearTimeout(installTimer);
    status = next;
    events.emit('status', next);
  };
  const offChannel = (): boolean => deps.channel() === 'stable' && (found?.release.prerelease ?? false);
  const autoInstallMode = () => deps.installSettings?.().autoInstall ?? 'off';

  async function fetchJson(url: string): Promise<unknown> {
    const res = await fetchFn(url, { headers: GITHUB_JSON });
    if (res.status === HTTP_NOT_FOUND) return null;
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${url}`);
    return res.json();
  }

  async function listReleases(channel: UpdateChannel): Promise<ParsedRelease[]> {
    if (channel === 'stable') {
      const latest = (await fetchJson(`${GITHUB_API}/repos/${repo}/releases/latest`)) as GitHubRelease | null;
      const parsed = latest ? toRelease(latest) : null;
      return parsed && !parsed.prerelease ? [parsed] : [];
    }
    const all = (await fetchJson(`${GITHUB_API}/repos/${repo}/releases?per_page=${NIGHTLY_LOOKBACK}`)) as GitHubRelease[] | null;
    return (all ?? []).map(toRelease).filter((r): r is ParsedRelease => r !== null);
  }

  async function findUpdate(channel: UpdateChannel): Promise<FoundHeadlessUpdate | null> {
    const manifestAsset = headlessManifestName(arch);
    const current = deps.currentVersion();
    const releases = (await listReleases(channel))
      .filter((r) => r.assets.has(manifestAsset) && compareVersions(r.version, current) > 0)
      .sort((a, b) => compareVersions(b.version, a.version));
    for (const release of releases) {
      const res = await fetchFn(release.assets.get(manifestAsset)!, { headers: { 'user-agent': GITHUB_JSON['user-agent'] } });
      if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${manifestAsset}`);
      const manifest = parseHeadlessManifest(await res.text());
      if (manifest.version !== release.version || manifest.tag !== release.tag) {
        throw new Error(`Release ${release.tag} carries a manifest for ${manifest.tag} (${manifest.version})`);
      }
      if (!verifyHeadlessManifest(manifest, deps.publicKey, signatureContext)) {
        throw new Error(`Update ${release.version} signature verification failed`);
      }
      const assetUrl = release.assets.get(manifest.asset);
      if (!assetUrl) throw new Error(`Release ${release.tag} is missing asset ${manifest.asset}`);
      return { release, manifest, assetUrl };
    }
    return null;
  }

  async function check(scheduled = false): Promise<void> {
    if (unavailable || shuttingDown || installation || status.state === 'checking' || status.state === 'downloading') return;
    if (status.state === 'ready' && !offChannel()) return;
    stagedTarball = null;
    set({ state: 'checking' });
    try { found = await findUpdate(deps.channel()); }
    catch (err) { found = null; return set({ state: 'error', message: describe(err) }); }
    if (!found) return set({ state: 'up-to-date', checkedAt: new Date().toISOString() });
    const { version, prerelease: nightly } = found.release;
    set({ state: 'available', version, nightly });
    if (scheduled && announced !== version) events.emit('found', (announced = version));
    if (autoInstallMode() !== 'off') await download();
  }

  async function download(): Promise<void> {
    const update = found;
    if (shuttingDown || status.state !== 'available' || !update) return;
    if (offChannel()) return check(false);
    const { version, prerelease: nightly } = update.release;
    set({ state: 'downloading', version, nightly, percent: 0 });
    const partFile = path.join(deps.updatesDir, `${update.manifest.asset}.part`);
    const finalFile = path.join(deps.updatesDir, update.manifest.asset);
    try {
      await rm(deps.updatesDir, { recursive: true, force: true });
      await mkdir(deps.updatesDir, { recursive: true });
      const res = await fetchFn(update.assetUrl, { headers: { 'user-agent': GITHUB_JSON['user-agent'] } });
      if (!res.ok || !res.body) throw new Error(`Download failed with status ${res.status}`);
      const total = Number(res.headers.get('content-length') ?? 0);
      const hash = createHash('sha256');
      let received = 0;
      let lastPercent = 0;
      const measure = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          hash.update(chunk);
          received += chunk.length;
          if (total > 0) {
            const percent = Math.min(100, Math.floor((received / total) * 100));
            if (percent !== lastPercent) set({ state: 'downloading', version, nightly, percent: (lastPercent = percent) });
          }
          done(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body), measure, createWriteStream(partFile));
      if (hash.digest('hex').toLowerCase() !== update.manifest.sha256.toLowerCase()) {
        throw new Error('Downloaded update checksum mismatch');
      }
      await rename(partFile, finalFile);
      stagedTarball = finalFile;
      set({ state: 'ready', version, nightly });
    } catch (err) {
      await rm(partFile, { force: true }).catch(() => undefined);
      return set({ state: 'error', message: describe(err) });
    }
    await syncAutoInstall();
  }

  async function activate(tarball: string, { version, sha256 }: HeadlessUpdateManifest): Promise<void> {
    const layout = detectManagedLayout(deps.appRoot);
    if (!layout) throw new Error(MANAGED_LAYOUT_ERROR);
    if ((await sha256File(tarball)).toLowerCase() !== sha256.toLowerCase()) throw new Error('Staged update checksum mismatch');
    if (path.resolve(layout.releasesDir, `v${version}`) === path.resolve(layout.currentReleaseDir)) {
      throw new Error(`Version ${version} is already the active release`);
    }
    await extractTarballSafely(tarball, layout.releasesDir, version);
    swapCurrentSymlink(layout, version);
    await pruneReleases(layout).catch((err) => console.error('[updates] could not delete old releases:', err));
  }

  function startInstall(): Promise<void> | null {
    if (status.state !== 'ready' || !found || !stagedTarball || offChannel()) return null;
    const { version, prerelease: nightly } = found.release;
    set({ state: 'installing', from: deps.currentVersion(), version, nightly });
    installation = activate(stagedTarball, found.manifest).catch((err) => {
      installation = null;
      set({ state: 'error', message: describe(err) });
      throw err;
    });
    return installation;
  }

  async function quitAndInstall(): Promise<void> {
    if (shuttingDown || installation) return;
    const pending = startInstall();
    if (!pending) return;
    await pending;
    await deps.onInstallRestart();
  }

  function autoInstall(): Promise<void> {
    return quitAndInstall().catch((err) => console.error('[updates] automatic install failed:', err));
  }

  async function syncAutoInstall(): Promise<void> {
    clearTimeout(installTimer);
    if (shuttingDown || installation) return;
    const settings = deps.installSettings?.();
    if (!settings || settings.autoInstall === 'off') return;
    if (status.state === 'available') return download();
    if (status.state !== 'ready') return;
    if (settings.autoInstall === 'now') return autoInstall();
    if (settings.autoInstall === 'scheduled') {
      const now = new Date();
      installTimer = setTimeout(() => { void autoInstall(); }, nextInstallAt(settings.installMinute, now) - now.getTime()).unref();
    }
  }

  async function prepareShutdown(installOnRestart: boolean): Promise<boolean> {
    shuttingDown = true;
    setAutoCheck(false);
    clearTimeout(installTimer);
    const pending = installation ?? (installOnRestart && autoInstallMode() === 'restart' ? startInstall() : null);
    if (!pending) return false;
    await pending;
    return true;
  }

  function setAutoCheck(enabled: boolean): void {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!enabled || unavailable || shuttingDown) return;
    const tick = (): void => {
      void check(true);
      timer = setTimeout(tick, AUTO_CHECK_INTERVAL_MS);
      timer.unref();
    };
    timer = setTimeout(tick, STARTUP_CHECK_DELAY_MS);
    timer.unref();
  }

  return {
    on: events.on.bind(events),
    off: events.off.bind(events),
    status: (): UpdateStatus => status,
    check: (): Promise<void> => check(false),
    download,
    quitAndInstall,
    prepareShutdown,
    setAutoCheck,
    syncAutoInstall,
  };
}

export type HeadlessUpdater = ReturnType<typeof createHeadlessUpdater>;
