import { createNodeRuntime } from './nodeRuntime';

export interface HostSecrets {
  isEncryptionAvailable(): Promise<boolean>;
  encrypt(text: string): Promise<Buffer>;
  decrypt(buf: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}

export interface HostCapabilities {
  dialogs: boolean;
  tray: boolean;
  shell: boolean;
  clipboard: boolean;
  windowChrome: boolean;
  powerMonitor: boolean;
}

export interface HostRuntime {
  userDataDir(): string;
  appDataDir(): string;
  isPackaged(): boolean;
  isReady(): boolean;
  appVersion(): string;
  appPath(): string;
  resourcesPath(): string;
  systemLocale(): string;
  cliSwitch(name: string): string | null;
  hasCliSwitch(name: string): boolean;
  fetch(url: string, init?: RequestInit): Promise<Response>;
  secrets: HostSecrets;
  capabilities: HostCapabilities;
  onResume(cb: () => void): () => void;
}

let current: HostRuntime | null = null;

/** Registers the active host runtime (Electron desktop or pure-Node headless); pass null in tests to reset. */
export function setHostRuntime(runtime: HostRuntime | null): void {
  current = runtime;
}

/** Returns the registered host runtime, defaulting lazily to the pure-Node runtime when none was installed. */
export function hostRuntime(): HostRuntime {
  return current ??= createNodeRuntime();
}
