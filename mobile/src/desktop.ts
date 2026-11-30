import type { MobileRange, MobileSnapshot, MobileTransport } from '@shared/mobileCompanion';

type Command =
  | { action: 'status' | 'forget' }
  | { action: 'pair'; code: string }
  | { action: 'snapshot'; range: MobileRange }
  | { action: 'theme'; scheme: 'dark' | 'light' | 'system' };

async function invoke<T>(command: Command): Promise<T> {
  const native = (window as Window & {
    webkit?: { messageHandlers: { spillway: { postMessage(command: Command): Promise<string> } } };
  }).webkit?.messageHandlers.spillway;
  if (!native) throw new Error('Open Spillway on iPhone to connect.');
  return JSON.parse(await native.postMessage(command)) as T;
}

export const desktop = {
  status: () => invoke<MobileTransport | null>({ action: 'status' }),
  pair: (code: string) => invoke<{ transport: MobileTransport; snapshot: MobileSnapshot }>({ action: 'pair', code }),
  forget: () => invoke<null>({ action: 'forget' }),
  snapshot: (range: MobileRange) => invoke<MobileSnapshot>({ action: 'snapshot', range }),
  theme: (scheme: 'dark' | 'light' | 'system') => invoke<null>({ action: 'theme', scheme }),
};
