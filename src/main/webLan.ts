import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { foundWebName, webLanId, type WebLanEndpoint } from '@shared/webAccess';
import { mobileLanHosts } from '@shared/mobileCompanion';
import { isRecord, startHost } from './mobileHost';
import { getSecrets, setWebLan } from './settingsStore';
import type { WebServer } from './webServer';

/** Arguments of `mobile/transport/cmd/host`. */
const IDENTITY_MODE = 'identity';
const DISCOVER_MODE = 'discover';
const LAN_ID = /^spillway-[0-9a-f]{16}$/;
const MAX_PORT = 65_535;

/** A certificate for the local network listener, saved as DER in base64. */
export interface WebLanIdentity { certificate: string; key: string }
interface LoadedIdentity { cert: string; key: string; pin: string }

/** The saved identity in the form a TLS server takes; null when it is missing or damaged. */
function load(identity: unknown): LoadedIdentity | null {
  if (!isRecord(identity) || typeof identity.certificate !== 'string' || typeof identity.key !== 'string') return null;
  try {
    const cert = new X509Certificate(Buffer.from(identity.certificate, 'base64'));
    const key = createPrivateKey({ key: Buffer.from(identity.key, 'base64'), format: 'der', type: 'pkcs8' });
    if (!cert.checkPrivateKey(key)) return null;
    return { cert: cert.toString(), key: key.export({ format: 'pem', type: 'pkcs8' }).toString(), pin: createHash('sha256').update(cert.raw).digest('hex') };
  } catch { return null; /* Not a certificate and its key. */ }
}

/** Kept for good once made: Spillways linked over the local network recognise this one by it. */
async function lanIdentity(): Promise<LoadedIdentity> {
  const saved = load(getSecrets().webLan);
  if (saved) return saved;
  const made = await startHost('local network', [IDENTITY_MODE], {}, (result) => {
    const loaded = load(result);
    return loaded && { loaded, identity: result as WebLanIdentity };
  });
  await made.close();
  await setWebLan({ certificate: made.identity.certificate, key: made.identity.key });
  return made.loaded;
}

/** Adds the encrypted local network listener to a running server, on the port after its own. */
export async function openWebLan(server: WebServer, webPort: number): Promise<WebLanEndpoint> {
  const { cert, key, pin } = await lanIdentity();
  return { pin, port: await server.listenSecurely({ cert, key, port: webPort === 0 ? 0 : webPort + 1 }) };
}

/** A Spillway that answered on the local network. Anyone there can claim any of this; only its certificate proves it. */
export interface FoundSpillway {
  /** Names its certificate (webLanId). */
  id: string;
  name: string;
  port: number;
  hosts: string[];
}

/** Keeps the entries that are well-formed. */
export function parseFound(value: unknown): FoundSpillway[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !LAN_ID.test(entry.id)) return [];
    const { id, port } = entry;
    const hosts = mobileLanHosts(entry.hosts);
    if (!hosts?.length || !Number.isInteger(port) || (port as number) < 1 || (port as number) > MAX_PORT) return [];
    return [{ id, port: port as number, hosts, name: foundWebName(entry.name) || id }];
  });
}

interface DiscoveryOptions { advertise?: WebLanEndpoint & { name: string }; browse: boolean }

function startWebDiscovery({ advertise, browse }: DiscoveryOptions, onFound: (found: FoundSpillway[]) => void) {
  return startHost('discovery', [DISCOVER_MODE], { ...advertise, advertise: !!advertise, browse },
    (result) => (isRecord(result) && typeof result.discoverable === 'boolean' ? { discoverable: result.discoverable } : null),
    (result) => { if (isRecord(result)) onFound(parseFound(result.found).filter(({ id }) => !advertise || id !== webLanId(advertise.pin))); });
}

/** Long enough that a host which can't run isn't started over and over. */
export const DISCOVERY_RETRY_MS = 30_000;

export interface WebDiscovery {
  searchAgain(): void;
  close(): Promise<void>;
}

/**
 * Looks for other Spillways, and lets them find this one when `advertise` is given, starting again whenever that stops.
 * `report` gets what is found and why it doesn't fully work.
 */
export function runWebDiscovery(options: DiscoveryOptions, report: (found: FoundSpillway[], problem: string | null) => void, start = startWebDiscovery): WebDiscovery {
  let closing = false;
  let host: Awaited<ReturnType<typeof startWebDiscovery>> | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let found: FoundSpillway[] = [];
  let problem: string | null = null;
  const publish = () => { if (!closing) report(found, problem); };

  const failed = (reason: string, cause?: unknown) => {
    if (closing) return;
    // Repeated every retry, so logged only when it is news.
    if (problem !== reason) console.error('[discovery]', reason, cause ?? '');
    host = null;
    found = [];
    problem = reason;
    publish();
    retry = setTimeout(() => { attempt = run(); }, DISCOVERY_RETRY_MS);
    retry.unref();
  };
  async function run(): Promise<void> {
    try {
      const started = await start(options, (next) => { found = next; publish(); });
      host = started;
      problem = options.advertise && !started.discoverable ? "Other computers can't find this one: another program is using UDP port 5353" : null;
      if (problem) console.error('[discovery]', problem);
      void started.closed.then(() => failed('Finding computers on the network stopped. It starts again within a minute'));
      publish();
    } catch (error) {
      failed(`Finding computers on the network couldn't start: ${error instanceof Error ? error.message : String(error)}`, error);
    }
  }
  let attempt = run();

  return {
    searchAgain: () => host?.searchAgain(),
    async close() {
      closing = true;
      clearTimeout(retry);
      await attempt;
      await host?.close();
    },
  };
}
