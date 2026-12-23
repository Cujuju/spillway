/** Stages and archives the standalone Linux headless Spillway tarball (and optional signed update manifest). */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appVersion } from '../appVersion.ts';
import {
  headlessManifestName, headlessTarballName, signHeadlessManifest, verifyHeadlessManifest,
} from '../src/main/headlessUpdateManifest.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const PUBLIC_KEY_FILE = path.join(ROOT, 'resources', 'update-public-key.pem');
const EXECUTABLE_MODE = 0o755;
const SUPPORTED_ARCHS = ['x64', 'arm64'];

function parseArgs(argv) {
  let arch = 'x64';
  let requireProxy = false;
  let skipBuild = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--require-proxy') requireProxy = true;
    else if (arg === '--skip-build') skipBuild = true;
    else if (arg === '--arch') arch = argv[++i];
    else if (arg.startsWith('--arch=')) arch = arg.slice('--arch='.length);
  }
  if (!SUPPORTED_ARCHS.includes(arch)) throw new Error(`--arch must be one of: ${SUPPORTED_ARCHS.join(', ')}`);
  return { arch, requireProxy, skipBuild };
}

function runCommand(cmd, args, cwd = ROOT) {
  execFileSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
}

function writeLfFile(filePath, content, executable = false) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content.replace(/\r\n/g, '\n'), 'utf8');
  if (executable) chmodSync(filePath, EXECUTABLE_MODE);
}

function launcherScript() {
  return `#!/usr/bin/env bash
set -euo pipefail

SOURCE="\${BASH_SOURCE[0]}"
while [ -L "$SOURCE" ]; do
  DIR="$(cd -P "$(dirname "$SOURCE")" >/dev/null 2>&1 && pwd)"
  SOURCE="$(readlink "$SOURCE")"
  [[ "$SOURCE" != /* ]] && SOURCE="$DIR/$SOURCE"
done
DIR="$(cd -P "$(dirname "$SOURCE")/.." >/dev/null 2>&1 && pwd)"

export SPILLWAY_RESOURCES_DIR="$DIR"
# systemd passes this file to the daemon; commands run from a shell need the same data directory, host and port.
ENV_FILE="\${HOME:-}/.config/spillway/headless.env"
if [ -r "$ENV_FILE" ]; then
  exec node --env-file="$ENV_FILE" "$DIR/out/headless/index.js" "$@"
fi
exec node "$DIR/out/headless/index.js" "$@"
`;
}

function systemdUnit() {
  return `[Unit]
Description=Spillway Headless Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=-%h/.config/spillway/headless.env
ExecStart=%h/.local/share/spillway-headless/current/bin/spillway-headless
# Preserve detached cli-proxy-api across supervisor restarts during proxy.handoff.
# On normal SIGTERM, headless.ts stops the proxy.
KillMode=process
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
`;
}

function installScript(version) {
  return `#!/usr/bin/env bash
set -euo pipefail

VERSION="${version}"
INSTALL_ROOT="\${SPILLWAY_INSTALL_DIR:-$HOME/.local/share/spillway-headless}"
ENABLE_SYSTEMD=0

for arg in "$@"; do
  case "$arg" in
    --systemd) ENABLE_SYSTEMD=1 ;;
    --install-dir=*) INSTALL_ROOT="\${arg#--install-dir=}" ;;
    *) echo "Unknown option: $arg" >&2; exit 1 ;;
  esac
done

SCRIPT_DIR="$(cd -P "$(dirname "\${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"
mkdir -p -- "$INSTALL_ROOT"
[[ "$INSTALL_ROOT" == /* ]] || INSTALL_ROOT="./$INSTALL_ROOT"
INSTALL_ROOT="$(cd -P -- "$INSTALL_ROOT" && printf '%s/' "$PWD")"
INSTALL_ROOT="\${INSTALL_ROOT%/}"
if [ "$ENABLE_SYSTEMD" -eq 1 ]; then
  # systemd rejects quotes, backslashes, globs, and control characters in ExecStart paths.
  case "$INSTALL_ROOT" in
    *[[:cntrl:]]*|*'\\'*|*'"'*|*"'"*|*'*'*|*'?'*|*'['*)
      echo "systemd cannot use this install path: $INSTALL_ROOT" >&2
      exit 1
      ;;
  esac
fi
RELEASES_DIR="$INSTALL_ROOT/releases"
TARGET_DIR="$RELEASES_DIR/v$VERSION"
STAGING_DIR="$RELEASES_DIR/.staging-$VERSION-$$"

mkdir -p "$RELEASES_DIR"
rm -rf "$STAGING_DIR"
cp -a "$SCRIPT_DIR" "$STAGING_DIR"
rm -rf "$TARGET_DIR"
mv "$STAGING_DIR" "$TARGET_DIR"

NEXT_LINK="$INSTALL_ROOT/.current.next.$$"
ln -sfn "releases/v$VERSION" "$NEXT_LINK"
mv -Tf "$NEXT_LINK" "$INSTALL_ROOT/current"

echo "Installed Spillway headless v$VERSION into $TARGET_DIR"
echo "Active symlink: $INSTALL_ROOT/current -> releases/v$VERSION"

if [ "$ENABLE_SYSTEMD" -eq 1 ]; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  EXEC_PATH="$INSTALL_ROOT/current/bin/spillway-headless"
  EXEC_PATH=\${EXEC_PATH//%/%%}
  while IFS= read -r line; do
    case "$line" in
      ExecStart=*) printf 'ExecStart="%s"\\n' "$EXEC_PATH" ;;
      *) printf '%s\\n' "$line" ;;
    esac
  done < "$TARGET_DIR/systemd/spillway-headless.service" > "$UNIT_DIR/spillway-headless.service"
  systemctl --user daemon-reload
  systemctl --user enable --now spillway-headless.service
  systemctl --user restart spillway-headless.service
  echo "Enabled and started systemd user unit: spillway-headless.service"
fi

CLI_TARGET="$INSTALL_ROOT/current/bin/spillway-headless"
CLI_DIR="$HOME/.local/bin"
CLI_LINK="$CLI_DIR/spillway-headless"
CLI_COMMAND="$CLI_TARGET"
if [ -e "$CLI_LINK" ] && [ ! -L "$CLI_LINK" ]; then
  echo "Kept the existing file $CLI_LINK; remove it and rerun to link the command there."
else
  mkdir -p "$CLI_DIR"
  ln -sfn "$CLI_TARGET" "$CLI_LINK"
  case ":$PATH:" in
    *":$CLI_DIR:"*) CLI_COMMAND="spillway-headless" ;;
    *)
      CLI_COMMAND="$CLI_LINK"
      echo "$CLI_DIR is not on PATH; add it to run spillway-headless by name."
      ;;
  esac
fi

echo ""
if [ "$ENABLE_SYSTEMD" -eq 1 ]; then
  "$CLI_TARGET" --login-url || echo "Could not make a sign-in link." >&2
  echo ""
  echo "Print another sign-in link any time:"
else
  echo "Start Spillway:"
  echo "  $CLI_COMMAND"
  echo "Then print a sign-in link:"
fi
echo "  $CLI_COMMAND --login-url"
`;
}

function stageSqlite(stageDir, arch) {
  const pkgSrc = path.join(ROOT, 'node_modules', 'better-sqlite3-multiple-ciphers');
  if (!existsSync(pkgSrc)) throw new Error('better-sqlite3-multiple-ciphers is not installed in node_modules');
  const pkgDst = path.join(stageDir, 'node_modules', 'better-sqlite3-multiple-ciphers');
  mkdirSync(pkgDst, { recursive: true });
  copyFileSync(path.join(pkgSrc, 'package.json'), path.join(pkgDst, 'package.json'));
  cpSync(path.join(pkgSrc, 'lib'), path.join(pkgDst, 'lib'), { recursive: true });
  copyLicense(path.join(pkgSrc, 'LICENSE'), path.join(pkgDst, 'LICENSE'), 'pnpm install --frozen-lockfile');

  const prebuildsDst = path.join(pkgDst, 'prebuilds');
  let copiedPrebuild = false;
  for (const variant of [`linux-${arch}.node`, `linuxmusl-${arch}.node`]) {
    const src = path.join(pkgSrc, 'prebuilds', variant);
    if (existsSync(src)) {
      mkdirSync(prebuildsDst, { recursive: true });
      copyFileSync(src, path.join(prebuildsDst, variant));
      copiedPrebuild = true;
    }
  }

  if (!copiedPrebuild) {
    for (const dir of ['src', 'deps']) {
      if (existsSync(path.join(pkgSrc, dir))) cpSync(path.join(pkgSrc, dir), path.join(pkgDst, dir), { recursive: true });
    }
    if (existsSync(path.join(pkgSrc, 'binding.gyp'))) {
      copyFileSync(path.join(pkgSrc, 'binding.gyp'), path.join(pkgDst, 'binding.gyp'));
    }
    if (process.platform === 'linux' && process.arch === arch) {
      runCommand('npm', ['rebuild', 'better-sqlite3-multiple-ciphers'], stageDir);
    }
  }

  if (process.platform === 'linux' && process.arch === arch) {
    execFileSync(
      process.execPath,
      ['-e', "const Db = require('./node_modules/better-sqlite3-multiple-ciphers'); const db = new Db(':memory:'); db.close();"],
      { cwd: stageDir, stdio: 'inherit' },
    );
  }
}

function sha256Of(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function readSigningKey(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.includes('BEGIN ') ? trimmed : readFileSync(trimmed, 'utf8');
}

function copyLicense(source, destination, fix) {
  if (!existsSync(source)) throw new Error(`Missing license notice: ${source}. Run ${fix}.`);
  copyFileSync(source, destination);
}

function stageLicenses(stageDir, proxyDir, hasProxy, hasTransport) {
  const dest = path.join(stageDir, 'licenses');
  mkdirSync(dest, { recursive: true });
  copyLicense(path.join(ROOT, 'LICENSE'), path.join(dest, 'Spillway.txt'), 'git restore LICENSE');
  const icons = 'src/renderer/src/assets/providers/LICENSE';
  copyLicense(path.join(ROOT, icons), path.join(dest, 'LobeHub-Icons.txt'), `git restore ${icons}`);
  for (const bundle of ['main', 'preload', 'renderer', 'headless']) {
    const name = `npm-${bundle}.txt`;
    copyLicense(path.join(ROOT, 'out', 'licenses', name), path.join(dest, name), 'pnpm build');
  }
  if (hasTransport) copyLicense(path.join(proxyDir, 'Tailcat.LICENSE.txt'), path.join(dest, 'Tailcat.LICENSE.txt'), 'pnpm mobile:transport for this target');
  if (!hasProxy) return;
  const fix = 'pnpm proxy:build for this target';
  copyLicense(path.join(proxyDir, 'LICENSE'), path.join(dest, 'CLIProxyAPI.txt'), fix);
  const goLicenses = path.join(proxyDir, 'licenses');
  if (!existsSync(goLicenses) || !readdirSync(goLicenses, { recursive: true, withFileTypes: true }).some((entry) => entry.isFile())) {
    throw new Error(`Missing Go dependency license notices: ${goLicenses}. Run ${fix}.`);
  }
  cpSync(goLicenses, path.join(dest, 'CLIProxyAPI-dependencies'), { recursive: true, dereference: true });
}

const { arch, requireProxy, skipBuild } = parseArgs(process.argv.slice(2));
const version = appVersion(ROOT);
const headlessOut = path.join(ROOT, 'out', 'headless');
const rendererOut = path.join(ROOT, 'out', 'renderer');

if (!skipBuild) {
  runCommand('pnpm', ['exec', 'electron-vite', 'build']);
  runCommand('pnpm', ['build:headless']);
}

if (!existsSync(path.join(headlessOut, 'index.js'))) throw new Error('Missing out/headless/index.js; run pnpm build:headless first');
if (!existsSync(path.join(rendererOut, 'index.html'))) throw new Error('Missing out/renderer/index.html; run pnpm build first');

const bundleName = `spillway-headless-linux-${arch}`;
const stageDir = path.join(DIST, bundleName);
rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });

cpSync(headlessOut, path.join(stageDir, 'out', 'headless'), { recursive: true });
cpSync(rendererOut, path.join(stageDir, 'out', 'renderer'), { recursive: true });

const proxyDir = path.join(ROOT, 'resources', 'bin', `linux-${arch}`);
/** Copies a target binary when it was built; `--require-proxy` makes a missing one an error. */
function stageBinary(name) {
  const source = path.join(proxyDir, name);
  if (!existsSync(source)) {
    if (requireProxy) throw new Error(`Missing Linux binary: ${source}`);
    return false;
  }
  const destination = path.join(stageDir, 'bin', name);
  mkdirSync(path.dirname(destination), { recursive: true });
  copyFileSync(source, destination);
  chmodSync(destination, EXECUTABLE_MODE);
  return true;
}
const hasProxy = stageBinary('cli-proxy-api');
// Local network discovery (src/main/webLan.ts).
const hasTransport = stageBinary('spillway-tailcat');

stageLicenses(stageDir, proxyDir, hasProxy, hasTransport);
writeLfFile(path.join(stageDir, 'bin', 'spillway-headless'), launcherScript(), true);
writeLfFile(path.join(stageDir, 'systemd', 'spillway-headless.service'), systemdUnit(), false);
writeLfFile(path.join(stageDir, 'install.sh'), installScript(version), true);
stageSqlite(stageDir, arch);

const tarballName = headlessTarballName(arch);
const tarballPath = path.join(DIST, tarballName);
rmSync(tarballPath, { force: true });
execFileSync('tar', ['-czf', tarballPath, '-C', DIST, bundleName], { stdio: 'inherit' });

const sha256 = sha256Of(tarballPath);
console.log(`Packaged ${tarballPath} (v${version}, sha256=${sha256})`);

const privateKeyPem = readSigningKey(process.env.SPILLWAY_UPDATE_KEY ?? '');
if (privateKeyPem) {
  const manifest = signHeadlessManifest(
    { version, tag: `v${version}`, asset: tarballName, sha256 },
    privateKeyPem,
  );
  if (existsSync(PUBLIC_KEY_FILE)) {
    const publicKeyPem = readFileSync(PUBLIC_KEY_FILE, 'utf8');
    if (!verifyHeadlessManifest(manifest, publicKeyPem)) {
      throw new Error(`Signed headless manifest failed verification against ${PUBLIC_KEY_FILE}`);
    }
  }
  const manifestPath = path.join(DIST, headlessManifestName(arch));
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`Signed ${manifestPath}`);
}
