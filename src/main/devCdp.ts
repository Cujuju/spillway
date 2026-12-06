// Early dev CDP switch configuration for unpackaged dev builds. Pure erasable TS.

/** Env override: unset/blank/'0' -> ephemeral, 1..65535 -> fixed, off/false/disabled/none/invalid -> disabled. */
export const DEV_CDP_ENV = 'SPILLWAY_CDP_PORT';
/** Bind loopback only so dev CDP is never exposed off-machine. */
export const DEV_CDP_HOST = '127.0.0.1';
/** Chromium port 0 allocates an ephemeral port and writes `<userData>/DevToolsActivePort`. */
export const DEV_CDP_EPHEMERAL_PORT = 0;

const MAX_TCP_PORT = 65_535;
const REMOTE_DEBUGGING_PORT_SWITCH = 'remote-debugging-port';
const REMOTE_DEBUGGING_ADDRESS_SWITCH = 'remote-debugging-address';
const REMOTE_DEBUGGING_PORT_FLAG = `--${REMOTE_DEBUGGING_PORT_SWITCH}`;
const DISABLED_VALUES = new Set(['off', 'false', 'disabled', 'none']);
const PORT_RE = /^(?:0|[1-9]\d*)$/;

export interface DevCdpCommandLine {
  hasSwitch(name: string): boolean;
  appendSwitch(name: string, value?: string): void;
}

export interface DevCdpOptions {
  isPackaged: boolean;
  isDevBuild: boolean;
  commandLine: DevCdpCommandLine;
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
}

/** Parses `SPILLWAY_CDP_PORT`: `0` for ephemeral, `1..65535` for fixed, `null` when disabled or invalid. */
export function resolveDevCdpPort(raw: string | undefined): number | null {
  if (raw === undefined) return DEV_CDP_EPHEMERAL_PORT;
  const trimmed = raw.trim();
  if (trimmed === '') return DEV_CDP_EPHEMERAL_PORT;
  if (DISABLED_VALUES.has(trimmed.toLowerCase())) return null;
  if (!PORT_RE.test(trimmed)) return null;
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= DEV_CDP_EPHEMERAL_PORT && port <= MAX_TCP_PORT ? port : null;
}

/** True when `--remote-debugging-port` was already supplied on the CLI (including via electron-vite). */
export function hasExplicitRemoteDebuggingPort(
  commandLine: Pick<DevCdpCommandLine, 'hasSwitch'>,
  argv: readonly string[] = process.argv,
): boolean {
  if (commandLine.hasSwitch(REMOTE_DEBUGGING_PORT_SWITCH)) return true;
  for (const arg of argv) {
    if (arg === '--') break;
    if (arg === REMOTE_DEBUGGING_PORT_FLAG || arg.startsWith(`${REMOTE_DEBUGGING_PORT_FLAG}=`)) {
      return true;
    }
  }
  return false;
}

/** Appends loopback CDP switches before `app.whenReady()` in unpackaged dev builds only. */
export function configureDevCdp({
  isPackaged,
  isDevBuild,
  commandLine,
  env = process.env,
  argv = process.argv,
}: DevCdpOptions): number | null {
  if (isPackaged || !isDevBuild) return null;
  if (hasExplicitRemoteDebuggingPort(commandLine, argv)) return null;
  const port = resolveDevCdpPort(env[DEV_CDP_ENV]);
  if (port === null) return null;
  commandLine.appendSwitch(REMOTE_DEBUGGING_ADDRESS_SWITCH, DEV_CDP_HOST);
  commandLine.appendSwitch(REMOTE_DEBUGGING_PORT_SWITCH, String(port));
  return port;
}
