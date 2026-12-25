/** `pnpm smoke:headless`: boots out/headless/index.js under pure Node on the fake proxy and verifies HTTP/auth/RPC. */

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { connect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { generate, userConfigYaml } from './fixtures.mts';
import { startDemoProxy } from './server.mts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HEADLESS_ENTRY = path.join(ROOT, 'out', 'headless', 'index.js');
const STARTUP_TIMEOUT_MS = 20_000;
const SCRATCH_RM_RETRIES = 10;
const SCRATCH_RM_RETRY_DELAY_MS = 100;
/** The daemon's default. Outside Linux, listening on every interface can raise a firewall prompt, so checking it takes this flag. */
const CHECK_LAN = process.platform === 'linux' || process.argv.includes('--discoverable');

/** The local network listener speaks TLS 1.3 with the certificate the daemon announced, and asks for credentials. */
function checkLan(port: number, pin: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port, rejectUnauthorized: false, minVersion: 'TLSv1.3', timeout: STARTUP_TIMEOUT_MS });
    let reply = '';
    socket.on('error', reject);
    socket.once('timeout', () => socket.destroy(new Error('The local network listener did not answer')));
    socket.once('secureConnect', () => {
      const found = createHash('sha256').update(socket.getPeerCertificate().raw).digest('hex');
      if (found !== pin) return socket.destroy(new Error(`The local network certificate is ${found}, expected ${pin}`));
      socket.end(`POST /api/rpc/proxyStatus HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    });
    socket.on('data', (chunk: Buffer) => { reply += chunk.toString('utf8'); });
    socket.once('end', () => {
      if (/^HTTP\/1\.1 401 /.test(reply)) resolve();
      else reject(new Error(`Unauthenticated RPC over the local network returned ${reply.split('\r\n')[0]}, expected 401`));
    });
  });
}

/** A computer asking to link gets no code, only `--link-code` beside the daemon does. */
async function checkLinkCode(port: number, linkCode: () => string): Promise<void> {
  const reply = await new Promise<string>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/pair/start', method: 'POST', rejectUnauthorized: false, timeout: STARTUP_TIMEOUT_MS }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      res.once('end', () => resolve(body));
    });
    req.on('error', reject);
    req.once('timeout', () => req.destroy(new Error('Asking for a linking code timed out')));
    req.end(JSON.stringify({ name: 'smoke' }));
  });
  const code = /^Code for "smoke": (\d{4}) (\d{4})$/m.exec(linkCode());
  if (!code) throw new Error('--link-code did not print a code');
  if (!reply.includes('session') || reply.includes(`${code[1]}${code[2]}`)) throw new Error('Unexpected reply to a computer asking to link');
}

async function run(): Promise<void> {
  const scratch = mkdtempSync(path.join(tmpdir(), 'spillway-headless-smoke-'));
  const profile = path.join(scratch, 'profile');
  mkdirSync(path.join(profile, 'proxy'), { recursive: true });
  const userConfig = path.join(profile, 'proxy', 'config.user.yaml');
  writeFileSync(userConfig, userConfigYaml());

  const data = generate(Date.now(), 2);
  const proxy = await startDemoProxy(data, userConfig);

  try {
    const token = execFileSync(process.execPath, [HEADLESS_ENTRY, `--user-data-dir=${profile}`, '--print-token'], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim();
    if (!token) throw new Error('--print-token returned empty output');

    const child = spawn(process.execPath, [
      HEADLESS_ENTRY,
      `--user-data-dir=${profile}`,
      `--proxy-endpoint=${proxy.endpoint}`,
      '--port=0',
      ...(CHECK_LAN ? [] : ['--no-discoverable']),
    ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });

    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });

    try {
      const { origin, lan } = await new Promise<{ origin: string; lan: { port: number; pin: string } | null }>((resolve, reject) => {
        let stdout = '';
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for headless server. stderr: ${stderr}`)), STARTUP_TIMEOUT_MS);
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Headless server exited early (${code}). stderr: ${stderr}`));
        });
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          const match = /listening on (http:\/\/[^\s]+)/.exec(stdout);
          const lanMatch = /listening on the local network, port (\d+), certificate ([0-9a-f]{64})\s/.exec(stdout);
          if (match?.[1] && (lanMatch || !CHECK_LAN)) {
            clearTimeout(timer);
            resolve({ origin: match[1], lan: lanMatch && { port: Number(lanMatch[1]), pin: lanMatch[2]! } });
          }
        });
      });

      if (lan) {
        await checkLan(lan.port, lan.pin);
        await checkLinkCode(lan.port, () => execFileSync(process.execPath, [HEADLESS_ENTRY, `--user-data-dir=${profile}`, '--link-code'], { cwd: ROOT, encoding: 'utf8', timeout: STARTUP_TIMEOUT_MS }));
      }

      const htmlRes = await fetch(`${origin}/`);
      if (htmlRes.status !== 200) throw new Error(`GET / returned ${htmlRes.status}`);
      const html = await htmlRes.text();
      if (!html.includes('<div id="root">')) throw new Error('index.html did not contain #root');

      const unauth = await fetch(`${origin}/api/rpc/proxyStatus`, { method: 'POST' });
      if (unauth.status !== 401) throw new Error(`Unauthenticated RPC returned ${unauth.status}, expected 401`);

      const rpc = (method: string, args: unknown[] = []) => fetch(`${origin}/api/rpc/${method}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ args }),
      });
      const authed = await rpc('proxyStatus');
      if (authed.status !== 200) throw new Error(`Authenticated RPC returned ${authed.status}`);
      const payload = await authed.json() as { result?: { state?: string; endpoint?: string } };
      if (!payload.result || typeof payload.result.state !== 'string') {
        throw new Error(`Unexpected proxyStatus payload: ${JSON.stringify(payload)}`);
      }

      const settingsReply = await (await rpc('getSettings')).json() as { result: { proxy: { executablePath: string } } };
      const settings = settingsReply.result;
      const changed = await rpc('setSettings', [{ ...settings, proxy: { ...settings.proxy, executablePath: path.join(scratch, 'other.exe') } }]);
      const kept = await changed.json() as typeof settingsReply;
      if (changed.status !== 200 || kept.result.proxy.executablePath !== settings.proxy.executablePath) {
        throw new Error('A remote caller could change the proxy executable');
      }

      const signInText = execFileSync(process.execPath, [HEADLESS_ENTRY, `--user-data-dir=${profile}`, '--login-url'], { cwd: ROOT, encoding: 'utf8' });
      const code = signInText.split(/\s+/).find((word) => word.startsWith(`${origin}/#login=`))?.split('#login=')[1];
      if (!code) throw new Error(`--login-url did not print a link to ${origin}: ${signInText}`);
      const signIn = () => fetch(`${origin}/api/auth/login`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }),
      });
      const signInStatuses = [(await signIn()).status, (await signIn()).status];
      if (signInStatuses.join() !== '200,401') throw new Error(`Sign-in code returned ${signInStatuses.join()}, expected 200 then 401`);

      console.log(`smoke:headless: ok, ${origin}, proxyStatus=${payload.result.state}${lan ? ', local network checked' : ''}`);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await Promise.race([exited, new Promise((r) => setTimeout(r, 3_000))]);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
    }
  } finally {
    await proxy.close();
    rmSync(scratch, { recursive: true, force: true, maxRetries: SCRATCH_RM_RETRIES, retryDelay: SCRATCH_RM_RETRY_DELAY_MS });
  }
}

await run();
