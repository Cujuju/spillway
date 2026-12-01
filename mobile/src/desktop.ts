import type { MobileRange, MobileSnapshot, MobileTransport } from '@shared/mobileCompanion';

export type MobileTab = 'dashboard' | 'activity' | 'connection';
type Chrome = {
  scheme: 'dark' | 'light' | 'system';
  tab: MobileTab;
  accent: string;
  background: string;
  editing: 'true' | 'false';
  refresh: 'hidden' | 'ready' | 'busy';
};

type Command =
  | { action: 'status' | 'forget' | 'scanSupported' | 'scan' }
  | { action: 'pair'; code: string }
  | { action: 'snapshot'; range: MobileRange }
  | ({ action: 'chrome' } & Chrome);

async function invoke<T>(command: Command): Promise<T> {
  const native = (window as Window & {
    webkit?: { messageHandlers: { spillway: { postMessage(command: Command): Promise<string> } } };
  }).webkit?.messageHandlers.spillway;
  if (!native) throw new Error('Open Spillway on iPhone to connect.');
  return JSON.parse(await native.postMessage(command)) as T;
}

export const desktop = {
  status: () => invoke<MobileTransport | null>({ action: 'status' }),
  scanSupported: () => invoke<boolean>({ action: 'scanSupported' }),
  scan: () => invoke<string | null>({ action: 'scan' }),
  pair: (code: string) => invoke<{ transport: MobileTransport; snapshot: MobileSnapshot | null }>({ action: 'pair', code }),
  forget: () => invoke<null>({ action: 'forget' }),
  snapshot: (range: MobileRange) => invoke<MobileSnapshot>({ action: 'snapshot', range }),
  chrome: (state: Chrome) => invoke<null>({ action: 'chrome', ...state }),
};
