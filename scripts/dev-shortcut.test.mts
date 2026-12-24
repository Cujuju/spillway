import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { DEV_SPLASH_FLAG } from '../src/main/devLaunch.ts';
import { linuxShortcut, macLauncherScript, WINDOWS_TASK_NAME } from './dev-shortcut.mts';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEV_LAUNCH_PS1 = path.join(SCRIPTS_DIR, 'dev-launch.ps1');
const DEV_SHORTCUT_PS1 = path.join(SCRIPTS_DIR, 'dev-shortcut.ps1');

// The launcher runs under zsh; its quoting is POSIX, so any POSIX shell checks the assignment.
const SHELLS: Partial<Record<NodeJS.Platform, string>> = { darwin: '/bin/zsh', linux: '/bin/sh', win32: String.raw`C:\Program Files\Git\bin\sh.exe` };
const shell = SHELLS[process.platform];
const ROOTS = ["/Users/jo's/projects/spillway", '/Users/a b/spillway', '/tmp/$HOME/`id`/$(id)', String.raw`/tmp/back\slash/"quoted"`];

it.runIf(shell && existsSync(shell))('assigns repo paths with quotes, spaces, $ and backticks verbatim', () => {
  for (const root of ROOTS) {
    const assignment = macLauncherScript(root).split('\n').find((line) => line.startsWith('repo='));
    const out = spawnSync(shell!, ['-c', `${assignment}\nprintf '%s' "$repo"`], { encoding: 'utf8' });
    expect({ root, status: out.status, stderr: out.stderr }).toEqual({ root, status: 0, stderr: '' });
    expect(out.stdout).toBe(root);
  }
});

it('installs and refreshes a per-user Linux launcher without putting paths in Exec', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'spillway-shortcut-'));
  try {
    const data = path.join(home, 'custom data');
    const relative = path.join('applications', 'dev.cujuju.spillway.dev.desktop');
    for (const xdg of [undefined, '', 'relative', data]) {
      const file = linuxShortcut('/old', xdg, home);
      expect(file).toBe(path.join(xdg === data ? data : path.join(home, '.local', 'share'), relative));
      const repo = "/tmp/jo's $HOME %f \"test\"\\dir\nnext";
      expect(linuxShortcut(repo, xdg, home)).toBe(file);
      const escaped = "/tmp/jo's $HOME %f \"test\"\\\\dir\\nnext";
      expect(readFileSync(file, 'utf8').split('\n')).toEqual(expect.arrayContaining([
        '[Desktop Entry]', 'Type=Application', 'Name=Spillway Dev', 'Terminal=false',
        'Exec=/bin/sh -lc "unset ELECTRON_RUN_AS_NODE && exec pnpm dev"',
        `Path=${escaped}`, `Icon=${escaped}/resources/icon.png`,
      ]));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it.runIf(process.platform === 'darwin')('generates a launcher zsh parses', () => {
  for (const root of ROOTS) expect(spawnSync('/bin/zsh', ['-n'], { input: macLauncherScript(root) }).status).toBe(0);
});

it('leaves dev CDP port selection to Electron instead of hardcoding REMOTE_DEBUGGING_PORT', () => {
  const shortcutMts = readFileSync(path.join(SCRIPTS_DIR, 'dev-shortcut.mts'), 'utf8');
  const quitTs = readFileSync(path.join(SCRIPTS_DIR, '..', 'src', 'main', 'quit.ts'), 'utf8');
  const launchScript = readFileSync(DEV_LAUNCH_PS1, 'utf8');
  expect(macLauncherScript('/tmp/spillway')).not.toContain('REMOTE_DEBUGGING_PORT');
  expect(shortcutMts).not.toContain('REMOTE_DEBUGGING_PORT');
  expect(quitTs).not.toContain('REMOTE_DEBUGGING_PORT');
  expect(launchScript).toContain("$retiredDefaultEnvKeys = @('REMOTE_DEBUGGING_PORT')");
});

it.runIf(process.platform === 'win32')('ignores retired -DefaultEnv REMOTE_DEBUGGING_PORT while keeping explicit env and other defaults', () => {
  const launchScript = readFileSync(DEV_LAUNCH_PS1, 'utf8');
  const blockMatch = launchScript.match(/(\$retiredDefaultEnvKeys[\s\S]*?^\s{4}\})/m);
  expect(blockMatch?.[1]).toBeTruthy();
  const block = blockMatch![1]!;
  const ps = `
    $DefaultEnv = @('REMOTE_DEBUGGING_PORT=9333', 'SPILLWAY_TEST_DEFAULT_ENV=applied')
    [Environment]::SetEnvironmentVariable('REMOTE_DEBUGGING_PORT', $null, 'Process')
    [Environment]::SetEnvironmentVariable('SPILLWAY_TEST_DEFAULT_ENV', $null, 'Process')
    ${block}
    if (-not [string]::IsNullOrEmpty([Environment]::GetEnvironmentVariable('REMOTE_DEBUGGING_PORT'))) {
      [Console]::Error.WriteLine('expected REMOTE_DEBUGGING_PORT to stay unset'); exit 1
    }
    if ([Environment]::GetEnvironmentVariable('SPILLWAY_TEST_DEFAULT_ENV') -ne 'applied') {
      [Console]::Error.WriteLine('expected other -DefaultEnv entry to apply'); exit 1
    }
    [Environment]::SetEnvironmentVariable('REMOTE_DEBUGGING_PORT', '9444', 'Process')
    ${block}
    if ([Environment]::GetEnvironmentVariable('REMOTE_DEBUGGING_PORT') -ne '9444') {
      [Console]::Error.WriteLine('expected explicit REMOTE_DEBUGGING_PORT to be preserved'); exit 1
    }
  `;
  const out = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
  expect({ status: out.status, stderr: out.stderr }).toEqual({ status: 0, stderr: '' });
});

it('guards Windows dev-launch against non-Default desktops and registers a matching interactive task', () => {
  const launchScript = readFileSync(DEV_LAUNCH_PS1, 'utf8');
  const shortcutScript = readFileSync(DEV_SHORTCUT_PS1, 'utf8');
  const shortcutMts = readFileSync(path.join(SCRIPTS_DIR, 'dev-shortcut.mts'), 'utf8');
  expect(shortcutMts).toContain(`WINDOWS_TASK_NAME = '${WINDOWS_TASK_NAME}'`);
  expect(launchScript).toContain('GetUserObjectInformationW');
  expect(launchScript).toContain("$interactiveDesktop = 'Default'");
  expect(launchScript).toContain('Start-ScheduledTask -TaskName $TaskName');
  expect(launchScript).toContain('Show-RunningApp');
  expect(shortcutScript).toContain('-LogonType Interactive');
  expect(shortcutScript).toContain('-ExecutionTimeLimit ([TimeSpan]::Zero)');
  expect(shortcutScript).toContain('-MultipleInstances Parallel');
});

it('keeps dev-launch.ps1 and macLauncherScript from targeting --dev-splash helper processes', () => {
  const launchScript = readFileSync(DEV_LAUNCH_PS1, 'utf8');
  const devLaunch = readFileSync(path.join(SCRIPTS_DIR, 'devLaunch.mts'), 'utf8');
  expect(launchScript).toContain(DEV_SPLASH_FLAG);
  expect(devLaunch).toContain('DEV_SPLASH_FLAG');
  expect(macLauncherScript('/tmp/spillway')).toContain(DEV_SPLASH_FLAG);
});

it.runIf(process.platform === 'win32')('filters --dev-splash helper command lines in PowerShell without rejecting near-misses', () => {
  const launchScript = readFileSync(DEV_LAUNCH_PS1, 'utf8');
  const match = launchScript.match(/\$_\.CommandLine -notmatch '([^']*--dev-splash[^']*)'/);
  expect(match?.[1]).toBeTruthy();
  const pattern = match![1]!;
  const ps = `
    $pattern = '${pattern.replaceAll("'", "''")}'
    $cases = @(
      @{ name = 'main'; cmd = '"C:\\repo\\node_modules\\electron\\dist\\electron.exe" "C:\\repo"'; expect = $true },
      @{ name = 'splash-end'; cmd = '"C:\\repo\\node_modules\\electron\\dist\\electron.exe" scripts/devSplash.mts --dev-splash'; expect = $false },
      @{ name = 'splash-mid'; cmd = '"C:\\repo\\node_modules\\electron\\dist\\electron.exe" scripts/devSplash.mts --dev-splash --user-data-dir=C:\\tmp'; expect = $false },
      @{ name = 'near-miss'; cmd = '"C:\\repo\\node_modules\\electron\\dist\\electron.exe" --dev-splash-x'; expect = $true }
    )
    foreach ($c in $cases) {
      $actual = $c.cmd -notmatch $pattern
      if ($actual -ne $c.expect) { [Console]::Error.WriteLine("$($c.name): expected $($c.expect), got $actual"); exit 1 }
    }
  `;
  const out = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
  expect({ status: out.status, stderr: out.stderr }).toEqual({ status: 0, stderr: '' });
});

it.runIf(process.platform === 'win32')('parses Windows launcher and shortcut scripts cleanly in Windows PowerShell', () => {
  const check = [DEV_LAUNCH_PS1, DEV_SHORTCUT_PS1]
    .map((file) => {
      const escaped = file.replaceAll("'", "''");
      return `$e = $null; [void][Management.Automation.Language.Parser]::ParseFile('${escaped}', [ref]$null, [ref]$e); if ($e.Count) { $e | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }`;
    })
    .join('; ');
  const out = spawnSync('powershell.exe', ['-NoProfile', '-Command', check], { encoding: 'utf8' });
  expect({ status: out.status, stderr: out.stderr }).toEqual({ status: 0, stderr: '' });
});
