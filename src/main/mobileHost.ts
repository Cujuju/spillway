import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { MOBILE_LAN_PIN, mobileLanHosts } from '@shared/mobileCompanion';
import { bundledTailcatPath } from './paths';

const START_TIMEOUT_MS = 18_000;
const STOP_TIMEOUT_MS = 2_000;
/** Argument that runs `mobile/transport/cmd/host` as the LAN listener instead of the Tailcat host. */
const LAN_MODE = 'lan';

/** The Go host prints a ready line followed by optional JSON updates. */
export async function startHost<T extends object>(
  name: string, args: string[], config: unknown, parse: (result: unknown) => T | null, update?: (result: unknown) => void,
) {
  const child = spawn(bundledTailcatPath(), args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let exited = false;
  const closed = new Promise<void>((resolve) => child.once('close', () => { exited = true; resolve(); }));
  const lines = createInterface({ input: child.stdout });
  try {
    const ready = await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${name} startup timed out.`)), START_TIMEOUT_MS);
      const fail = () => { clearTimeout(timer); reject(new Error(`The ${name} host could not start.`)); };
      child.on('error', fail);
      child.stdin.on('error', fail);
      lines.once('close', fail);
      lines.once('line', (line) => {
        clearTimeout(timer);
        let result: T | null = null;
        try { result = parse(JSON.parse(line)); } catch { /* invalid JSON is rejected below */ }
        if (!result) {
          reject(new Error(`The ${name} host returned invalid configuration.`));
          return;
        }
        if (update) lines.on('line', (next) => {
          try { update(JSON.parse(next)); } catch { /* keep the last valid reading */ }
        });
        resolve(result);
      });
      child.stdin.write(JSON.stringify(config) + '\n');
    });
    return {
      ...ready,
      /** Resolves once it stopped, by itself or through `close`. */
      closed,
      get active() { return !exited; },
      /** Makes discovery ask right away. */
      searchAgain() { if (!exited) child.stdin.write('\n'); },
      async close() {
        if (exited) return;
        child.stdin.end();
        const timer = setTimeout(() => child.kill(), STOP_TIMEOUT_MS);
        try { await closed; } finally { clearTimeout(timer); }
      },
    };
  } catch (error) {
    child.kill();
    await closed;
    throw error;
  } finally {
    if (!update) lines.close();
  }
}

type Identity = Record<string, unknown>;
export const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export function startMobileTailcat(target: string, identity: unknown) {
  return startHost('Tailcat', [], { target, identity }, (result) => {
    if (!isRecord(result) || typeof result.address !== 'string' || !result.address || !isRecord(result.identity) || !result.identity.Private) return null;
    return { address: result.address, identity: result.identity };
  });
}

/** TLS listener on every interface for phones on the same network; its certificate's pin goes in pairing codes. */
export async function startMobileLan(target: string, port: number, identity: unknown) {
  let hosts: string[] = [];
  const host = await startHost('local network', [LAN_MODE], { target, port, identity }, (result) => {
    if (!isRecord(result) || !Number.isInteger(result.port) || typeof result.pin !== 'string' || !MOBILE_LAN_PIN.test(result.pin)
      || !isRecord(result.identity) || typeof result.identity.certificate !== 'string') return null;
    const initial = mobileLanHosts(result.hosts);
    if (!initial) return null;
    hosts = initial;
    return { port: result.port as number, pin: result.pin, discoverable: result.discoverable === true, identity: result.identity as Identity };
  }, (result) => {
    if (isRecord(result)) hosts = mobileLanHosts(result.hosts) ?? hosts;
  });
  return {
    ...host,
    get active() { return host.active; },
    get hosts() { return hosts; },
  };
}
