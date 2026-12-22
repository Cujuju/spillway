import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { MOBILE_TAILSCALE_PORT, tailscaleOrigin } from '@shared/mobileCompanion';

const exec = promisify(execFile);
const CLI_TIMEOUT_MS = 3_000;
type Status = { BackendState?: string; Self?: { DNSName?: string } };
type Serve = { TCP?: Record<string, { HTTPS?: boolean }>; Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> };

function clients(): string[] {
  switch (process.platform) {
    case 'darwin': return ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', 'tailscale'];
    case 'win32': return [path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Tailscale', 'tailscale.exe'), 'tailscale'];
    default: return ['tailscale'];
  }
}

async function json<T>(client: string, args: string[]): Promise<T | null> {
  try {
    const env = process.platform === 'darwin' ? { ...process.env, TAILSCALE_BE_CLI: '1' } : process.env;
    const { stdout } = await exec(client, args, { env, timeout: CLI_TIMEOUT_MS, windowsHide: true });
    return JSON.parse(stdout) as T;
  } catch { return null; }
}

export function activeTailscaleOrigin(serve: Serve | null, target: string): string | null {
  for (const [hostPort, web] of Object.entries(serve?.Web ?? {})) {
    const port = hostPort.split(':')[1];
    if (!port || !serve?.TCP?.[port]?.HTTPS) continue;
    const proxy = web.Handlers?.['/']?.Proxy?.replace(/\/$/, '').replace('http://localhost:', 'http://127.0.0.1:');
    if (proxy !== target) continue;
    const origin = tailscaleOrigin(`https://${hostPort}`);
    if (origin) return origin;
  }
  return null;
}

async function readTailscale(target: string): Promise<{ served: string | null; dns: string | undefined } | null> {
  for (const client of clients()) {
    const status = await json<Status>(client, ['status', '--json', '--peers=false']);
    if (status?.BackendState !== 'Running') continue;
    const serve = await json<Serve>(client, ['serve', 'status', '--json']);
    return { served: activeTailscaleOrigin(serve, target), dns: status.Self?.DNSName?.replace(/\.$/, '') };
  }
  return null;
}

/** The HTTPS origin Tailscale Serve proxies to `target` now. */
export async function servedTailscaleOrigin(target: string): Promise<string | null> {
  return (await readTailscale(target))?.served ?? null;
}

/** The served origin, else the one the suggested Serve command would create. */
export async function detectTailscaleAddress(target: string): Promise<string | null> {
  const tailscale = await readTailscale(target);
  if (!tailscale) return null;
  return tailscale.served ?? (tailscale.dns ? tailscaleOrigin(`https://${tailscale.dns}:${MOBILE_TAILSCALE_PORT}`) : null);
}
