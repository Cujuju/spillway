import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** A login shell that sources slow profiles still answers well within this; past it the inherited PATH is used. */
const LOOKUP_TIMEOUT_MS = 5_000;
/** Brackets PATH in shell output, so profile banners printed by an interactive shell are ignored. */
const MARKER = '__SPILLWAY_PATH__';
/** Machine then user PATH, as Windows composes a new logon's PATH; .NET expands REG_EXPAND_SZ entries. */
const WINDOWS_SCRIPT = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')";
const SHELL_SCRIPT = `printf '%s%s%s' '${MARKER}' "$PATH" '${MARKER}'`;

const isPathKey = (key: string, platform: NodeJS.Platform) => (platform === 'win32' ? key.toUpperCase() === 'PATH' : key === 'PATH');

/** A copy of `env` with one PATH key. Windows env blocks can hold `Path` and `PATH` both; a child reads either. */
export function withPath(env: NodeJS.ProcessEnv, value: string, platform = process.platform): NodeJS.ProcessEnv {
  const out = Object.fromEntries(Object.entries(env).filter(([key]) => !isPathKey(key, platform)));
  out[platform === 'win32' ? 'Path' : 'PATH'] = value;
  return out;
}

/** `fresh` entries first, then inherited ones it lacks (launcher additions); empty and repeated entries dropped. */
export function mergePaths(fresh: string, inherited: string, platform = process.platform): string {
  const sep = platform === 'win32' ? ';' : ':';
  const norm = (entry: string) => (platform === 'win32' ? entry.replace(/[\\/]+$/, '').toLowerCase() : entry.replace(/\/+$/, ''));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of [...fresh.split(sep), ...inherited.split(sep)]) {
    const trimmed = entry.trim();
    if (!trimmed || seen.has(norm(trimmed))) continue;
    seen.add(norm(trimmed));
    out.push(trimmed);
  }
  return out.join(sep);
}

/** An AppImage mounts at a new random path each launch and its launcher puts that on PATH; a restart inherits the old one too. */
function withoutAppImageMounts(value: string, { APPIMAGE, APPDIR }: NodeJS.ProcessEnv): string {
  if (!APPIMAGE || !APPDIR) return value;
  return value.split(':').filter((entry) => entry !== APPDIR && !entry.startsWith(`${APPDIR}/`) && !/\/\.mount_[^/]+(\/|$)/.test(entry)).join(':');
}

/** PATH between the markers, or null when the shell printed none. */
export function parseShellPath(stdout: string): string | null {
  const start = stdout.indexOf(MARKER);
  const end = stdout.indexOf(MARKER, start + MARKER.length);
  return start < 0 || end < 0 ? null : stdout.slice(start + MARKER.length, end);
}

async function freshPath(): Promise<string | null> {
  const options = { timeout: LOOKUP_TIMEOUT_MS, windowsHide: true, encoding: 'utf8' as const };
  if (process.platform === 'win32') {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT], options);
    return stdout.trim() || null;
  }
  // -i and -l: profiles that add CLI directories (agy, Homebrew) run only in interactive or login shells.
  const { stdout } = await run(process.env.SHELL || '/bin/sh', ['-ilc', SHELL_SCRIPT], options);
  return parseShellPath(stdout);
}

/** A new terminal's PATH merged with the inherited one, which can miss directories CLIs (agy) added since logon. Inherited PATH on failure. */
export async function userPath(env: NodeJS.ProcessEnv = process.env): Promise<{ value: string; error?: string }> {
  const inherited = withoutAppImageMounts(Object.entries(env).find(([key]) => isPathKey(key, process.platform))?.[1] ?? '', env);
  try {
    const fresh = await freshPath();
    if (!fresh) return { value: inherited, error: 'lookup printed no PATH' };
    return { value: mergePaths(withoutAppImageMounts(fresh, env), inherited) };
  } catch (error) {
    return { value: inherited, error: error instanceof Error ? error.message : String(error) };
  }
}
