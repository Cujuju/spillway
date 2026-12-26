import { createNoticeBridge } from '@cujuju/electron-notices';
import { contextBridge, ipcRenderer } from 'electron';
import { EVENTS, INVOKE, NOTICE_OVERLAY_ARG, PAGE_GENERATION, SEND, type DesktopApi } from '@shared/ipc';
import { unwrapRemoteError } from '@shared/ipcError';
import { HOUR_CYCLE_ARG, parseHourCycle } from '@shared/timeFormat';

type Fn = (...args: unknown[]) => unknown;
const hourCycle = parseHourCycle(process.argv.find((a) => a.startsWith(HOUR_CYCLE_ARG))?.slice(HOUR_CYCLE_ARG.length));
const api: Record<string, unknown> = { platform: process.platform, hourCycle, noticeOverlaySupported: process.argv.includes(NOTICE_OVERLAY_ARG) };

// Bound once per page load: main rejects this page's invokes after it switches instances.
const generation: unknown = ipcRenderer.sendSync(PAGE_GENERATION);
for (const [method, channel] of Object.entries(INVOKE)) {
  api[method] = ((...args: unknown[]) => ipcRenderer.invoke(channel, generation, ...args).catch(unwrapRemoteError)) satisfies Fn;
}
for (const [method, channel] of Object.entries(SEND)) {
  api[method] = (() => ipcRenderer.send(channel)) satisfies Fn;
}
for (const [method, channel] of Object.entries(EVENTS)) {
  api[method] = (cb: (payload?: unknown) => void, delivery?: 'notify') => {
    const listener = delivery === 'notify' ? () => cb() : (_e: Electron.IpcRendererEvent, payload: unknown) => cb(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };
}

contextBridge.exposeInMainWorld('api', api as unknown as DesktopApi);

contextBridge.exposeInMainWorld('notices', createNoticeBridge(ipcRenderer));
