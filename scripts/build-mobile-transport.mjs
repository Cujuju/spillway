import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const moduleDir = path.join(root, 'mobile', 'transport');
const flags = ['-mod=readonly', '-tags', 'ts_omit_webclient'];
const noticeFile = /^(?:licen[cs]es?|copying|notice|copyright|patents|unlicense)(?:[._-].+)?$/i;
const packagesFormat = '{{if .Standard}}{{.Dir}}{{else}}{{with .Module}}{{if not .Main}}{{.Path}}|{{.Version}}|{{.Dir}}|{{end}}{{end}}{{.Dir}}{{end}}';
const desktopTargets = new Set(['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64']);
const go = (args, env = {}, stdio = 'pipe') => execFileSync('go', args, {
  cwd: moduleDir, env: { ...process.env, ...env }, encoding: 'utf8', stdio, maxBuffer: 8 * 1024 * 1024,
});
const xcrun = (args) => execFileSync('xcrun', args, { encoding: 'utf8' }).trim();

function notices(entry, targets, destination) {
  const goRoot = go(['env', 'GOROOT']).trim();
  const goVersion = go(['env', 'GOVERSION']).trim();
  const entries = new Map();
  const visited = new Set();
  function collect(name, version, root, dir) {
    const key = `${name}@${version}`;
    if (!entries.has(key)) entries.set(key, new Map());
    const files = entries.get(key);
    for (let current = dir; !visited.has(current); current = path.dirname(current)) {
      const relative = path.relative(root, current);
      if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Invalid Go package directory: ${current}`);
      visited.add(current);
      for (const file of readdirSync(current, { withFileTypes: true })) {
        if (!file.isFile() || !noticeFile.test(file.name) || file.name.endsWith('.go')) continue;
        files.set(path.join(relative, file.name), readFileSync(path.join(current, file.name), 'utf8'));
      }
      if (current === root) break;
    }
  }
  for (const env of targets) {
    const deps = go(['list', ...flags, '-deps', '-f', packagesFormat, entry], env).trim();
    for (const line of deps.split(/\r?\n/)) {
      const [name, version, root, dir] = line.split('|');
      if (name === 'github.com/tailscale/web-client-prebuilt') throw new Error('Unexpected Tailscale web client asset dependency');
      if (dir) collect(name, version, root, dir);
      else if (name.startsWith(goRoot + path.sep)) collect('Go', goVersion, goRoot, name);
    }
  }
  if (targets.some((target) => target.GOARCH === 'amd64')) {
    const source = 'src/runtime/memmove_amd64.s';
    const header = readFileSync(path.join(goRoot, source), 'utf8').match(/^(?:\/\/[^\n]*\n)+/)?.[0];
    if (!header?.includes('Lucent Technologies')) throw new Error('Go runtime notice is missing');
    entries.get(`Go@${goVersion}`).set(source, header.replace(/^\/\/ ?/gm, ''));
  }
  const output = [];
  for (const [module, files] of [...entries].sort(([a], [b]) => a.localeCompare(b, 'en'))) {
    if (!files.size) throw new Error(`Go dependency license is missing: ${module}`);
    for (const [file, contents] of [...files].sort(([a], [b]) => a.localeCompare(b, 'en'))) {
      output.push(`=== ${module} / ${file} ===\n\n${contents.trim()}\n`);
    }
  }
  writeFileSync(destination, output.join('\n'));
}

function desktop(target) {
  if (!desktopTargets.has(target)) throw new Error(`Unsupported desktop Tailcat target: ${target}`);
  const [platform, arch] = target.split('-');
  const env = { GOOS: platform === 'win32' ? 'windows' : platform, GOARCH: arch === 'x64' ? 'amd64' : arch, CGO_ENABLED: '0' };
  const dir = path.join(root, 'resources', 'bin', target);
  const executable = platform === 'win32' ? 'spillway-tailcat.exe' : 'spillway-tailcat';
  const entry = './cmd/host';
  mkdirSync(dir, { recursive: true });
  go(['build', ...flags, '-trimpath', '-ldflags=-s -w', '-o', path.join(dir, executable), entry], env, 'inherit');
  notices(entry, [env], path.join(dir, 'Tailcat.LICENSE.txt'));
}

function ios() {
  const { PLATFORM_NAME: sdk, SDKROOT, ARCHS, DERIVED_FILE_DIR: dir, IPHONEOS_DEPLOYMENT_TARGET: minimum } = process.env;
  if (!dir || !SDKROOT || !ARCHS || !minimum || !['iphoneos', 'iphonesimulator'].includes(sdk)) throw new Error('Run the iOS transport build from Xcode.');
  const clang = xcrun(['--sdk', sdk, '--find', 'clang']);
  const entry = './cmd/ios';
  const output = path.join(dir, 'libSpillwayTailcat.a');
  const arches = ARCHS.trim().split(/\s+/);
  const slices = [];
  const targets = [];
  for (const arch of arches) {
    const triple = `${arch}-apple-ios${minimum}${sdk === 'iphonesimulator' ? '-simulator' : ''}`;
    const cflags = `-isysroot "${SDKROOT}" -target ${triple}`;
    const env = { GOOS: 'ios', GOARCH: arch === 'x86_64' ? 'amd64' : arch, CGO_ENABLED: '1', CC: clang, CGO_CFLAGS: cflags, CGO_LDFLAGS: cflags };
    const slice = arches.length === 1 ? output : path.join(dir, `libSpillwayTailcat-${arch}.a`);
    go(['build', ...flags, '-trimpath', '-buildmode=c-archive', '-o', slice, entry], env, 'inherit');
    slices.push(slice);
    targets.push(env);
  }
  if (slices.length > 1) xcrun(['lipo', '-create', ...slices, '-output', output]);
  notices(entry, targets, path.join(dir, 'Tailcat.LICENSE.txt'));
}

const targets = process.argv.slice(2);
if (targets[0] === '--ios') ios();
else for (const target of targets.length ? targets : [`${process.platform}-${process.arch}`]) desktop(target);
