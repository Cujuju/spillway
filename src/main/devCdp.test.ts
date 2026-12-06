import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  configureDevCdp,
  DEV_CDP_ENV,
  DEV_CDP_EPHEMERAL_PORT,
  DEV_CDP_HOST,
  hasExplicitRemoteDebuggingPort,
  resolveDevCdpPort,
  type DevCdpCommandLine,
} from './devCdp';

const execFileAsync = promisify(execFile);
const QUIT_MJS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.claude', 'skills', 'restart-dev', 'quit.mjs');

function fakeCommandLine(initialSwitches: string[] = []): DevCdpCommandLine & { appended: [string, string | undefined][] } {
  const switches = new Set(initialSwitches);
  const appended: [string, string | undefined][] = [];
  return {
    appended,
    hasSwitch: (name) => switches.has(name),
    appendSwitch: (name, value) => {
      switches.add(name);
      appended.push([name, value]);
    },
  };
}

describe('resolveDevCdpPort', () => {
  it('defaults unset, blank, and zero values to the ephemeral port 0', () => {
    expect(resolveDevCdpPort(undefined)).toBe(DEV_CDP_EPHEMERAL_PORT);
    expect(resolveDevCdpPort('')).toBe(DEV_CDP_EPHEMERAL_PORT);
    expect(resolveDevCdpPort('   ')).toBe(DEV_CDP_EPHEMERAL_PORT);
    expect(resolveDevCdpPort('0')).toBe(DEV_CDP_EPHEMERAL_PORT);
    expect(resolveDevCdpPort(' 0 ')).toBe(DEV_CDP_EPHEMERAL_PORT);
  });

  it('accepts valid fixed TCP ports 1..65535', () => {
    expect(resolveDevCdpPort('1')).toBe(1);
    expect(resolveDevCdpPort('9222')).toBe(9222);
    expect(resolveDevCdpPort(' 9444 ')).toBe(9444);
    expect(resolveDevCdpPort('65535')).toBe(65_535);
  });

  it('disables CDP for opt-out keywords and invalid values', () => {
    for (const raw of ['off', 'OFF', 'false', 'False', 'disabled', 'none', ' NONE ', '65536', '-1', '9222.5', '0x1234', '09222', '+9222', '1e3', 'abc']) {
      expect(resolveDevCdpPort(raw), `input=${raw}`).toBeNull();
    }
  });
});

describe('configureDevCdp', () => {
  it('appends loopback host and ephemeral port 0 in unpackaged dev builds by default', () => {
    const commandLine = fakeCommandLine();
    const port = configureDevCdp({ isPackaged: false, isDevBuild: true, commandLine, env: {}, argv: ['electron', '.'] });
    expect(port).toBe(0);
    expect(commandLine.appended).toEqual([
      ['remote-debugging-address', DEV_CDP_HOST],
      ['remote-debugging-port', '0'],
    ]);
  });

  it('honors a fixed port override from SPILLWAY_CDP_PORT', () => {
    const commandLine = fakeCommandLine();
    const port = configureDevCdp({
      isPackaged: false,
      isDevBuild: true,
      commandLine,
      env: { [DEV_CDP_ENV]: '9444' },
      argv: ['electron', '.'],
    });
    expect(port).toBe(9444);
    expect(commandLine.appended).toEqual([
      ['remote-debugging-address', DEV_CDP_HOST],
      ['remote-debugging-port', '9444'],
    ]);
  });

  it('disables dev CDP when SPILLWAY_CDP_PORT opts out or is invalid', () => {
    for (const value of ['off', 'false', 'disabled', 'none', '99999', 'nope']) {
      const commandLine = fakeCommandLine();
      const port = configureDevCdp({
        isPackaged: false,
        isDevBuild: true,
        commandLine,
        env: { [DEV_CDP_ENV]: value },
        argv: ['electron', '.'],
      });
      expect(port, `env=${value}`).toBeNull();
      expect(commandLine.appended).toEqual([]);
    }
  });

  it('never enables CDP in packaged or production builds', () => {
    for (const mode of [
      { isPackaged: true, isDevBuild: false },
      { isPackaged: true, isDevBuild: true },
      { isPackaged: false, isDevBuild: false },
    ]) {
      const commandLine = fakeCommandLine();
      const port = configureDevCdp({
        ...mode,
        commandLine,
        env: { [DEV_CDP_ENV]: '9444' },
        argv: ['electron', '.'],
      });
      expect(port).toBeNull();
      expect(commandLine.appended).toEqual([]);
    }
  });

  it('backs off when --remote-debugging-port is passed via commandLine or argv', () => {
    const withSwitch = fakeCommandLine(['remote-debugging-port']);
    expect(configureDevCdp({ isPackaged: false, isDevBuild: true, commandLine: withSwitch, env: {}, argv: ['electron', '.'] })).toBeNull();
    expect(withSwitch.appended).toEqual([]);

    const withEqualsArg = fakeCommandLine();
    expect(configureDevCdp({
      isPackaged: false,
      isDevBuild: true,
      commandLine: withEqualsArg,
      env: {},
      argv: ['electron', '.', '--remote-debugging-port=9555'],
    })).toBeNull();
    expect(withEqualsArg.appended).toEqual([]);

    const withSeparateArg = fakeCommandLine();
    expect(configureDevCdp({
      isPackaged: false,
      isDevBuild: true,
      commandLine: withSeparateArg,
      env: {},
      argv: ['electron', '.', '--remote-debugging-port', '9555'],
    })).toBeNull();
    expect(withSeparateArg.appended).toEqual([]);
  });

  it('ignores --remote-debugging-port appearing after the -- option terminator', () => {
    const commandLine = fakeCommandLine();
    expect(hasExplicitRemoteDebuggingPort(commandLine, ['electron', '.', '--', '--remote-debugging-port=9555'])).toBe(false);
    expect(configureDevCdp({
      isPackaged: false,
      isDevBuild: true,
      commandLine,
      env: {},
      argv: ['electron', '.', '--', '--remote-debugging-port=9555'],
    })).toBe(0);
  });
});

describe('restart-dev quit.mjs discovery', () => {
  it('discovers the live port from DevToolsActivePort and rejects stale browser IDs', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'spillway-quit-cdp-'));
    const liveBrowserPath = '/devtools/browser/live-instance-guid';
    let versionHits = 0;
    let listHits = 0;
    const srv = createServer((req, res) => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      if (req.url === '/json/version') {
        versionHits++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}${liveBrowserPath}` }));
        return;
      }
      if (req.url === '/json/list') {
        listHits++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{
          type: 'page',
          url: 'http://127.0.0.1:5173/index.html',
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/main`,
        }]));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('mock CDP server did not bind');

    try {
      const runDiscovery = async (userDataDir: string, envOverrides: Record<string, string | undefined> = {}) => {
        const script = [
          `import { collectCdpCandidates, findLiveMainWindow } from ${JSON.stringify(pathToFileURL(QUIT_MJS).href)};`,
          `const candidates = collectCdpCandidates(${JSON.stringify(userDataDir)}, process.env);`,
          `const found = await findLiveMainWindow(candidates);`,
          `console.log(JSON.stringify({ candidates, port: found?.port ?? null, wsUrl: found?.page?.webSocketDebuggerUrl ?? null }));`,
        ].join('\n');
        const env: NodeJS.ProcessEnv = { ...process.env };
        delete env.SPILLWAY_CDP_PORT;
        delete env.REMOTE_DEBUGGING_PORT;
        for (const [k, v] of Object.entries(envOverrides)) {
          if (v === undefined) delete env[k];
          else env[k] = v;
        }
        const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], { env });
        return JSON.parse(stdout) as { candidates: { port: number; source: string }[]; port: number | null; wsUrl: string | null };
      };

      // Empty userData with no env overrides returns no candidates (never probes hardcoded 9333).
      expect(await runDiscovery(dir)).toEqual({ candidates: [], port: null, wsUrl: null });

      // Matching DevToolsActivePort verifies /json/version and finds index.html.
      writeFileSync(path.join(dir, 'DevToolsActivePort'), `${addr.port}\n${liveBrowserPath}\n`);
      const live = await runDiscovery(dir);
      expect(live.port).toBe(addr.port);
      expect(live.wsUrl).toBe(`ws://127.0.0.1:${addr.port}/devtools/page/main`);
      expect(versionHits).toBe(1);
      expect(listHits).toBe(1);

      // Stale DevToolsActivePort (reassigned port with a different browser GUID) is rejected.
      writeFileSync(path.join(dir, 'DevToolsActivePort'), `${addr.port}\n/devtools/browser/stale-guid\n`);
      const stale = await runDiscovery(dir);
      expect(stale.port).toBeNull();
      expect(listHits).toBe(1);

      // Explicit SPILLWAY_CDP_PORT works as fallback when DevToolsActivePort is absent.
      rmSync(path.join(dir, 'DevToolsActivePort'));
      const fallback = await runDiscovery(dir, { SPILLWAY_CDP_PORT: String(addr.port) });
      expect(fallback.port).toBe(addr.port);
      expect(listHits).toBe(2);
    } finally {
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
