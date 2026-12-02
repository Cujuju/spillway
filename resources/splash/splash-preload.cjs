// Receive-only preload for the boot splash. Nothing here can invoke app IPC or mutate state.
const { contextBridge, ipcRenderer } = require('electron');

const THEME_ARG = '--splash-theme=';
const NAME_ARG = '--splash-name=';

function readJsonArg(prefix) {
  const arg = process.argv.find((a) => a.startsWith(prefix));
  if (!arg) return null;
  try {
    const parsed = JSON.parse(decodeURIComponent(arg.slice(prefix.length)));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readStringArg(prefix) {
  const arg = process.argv.find((a) => a.startsWith(prefix));
  if (!arg) return null;
  try {
    return decodeURIComponent(arg.slice(prefix.length)) || null;
  } catch {
    return null;
  }
}

contextBridge.exposeInMainWorld('spillwaySplash', {
  theme: readJsonArg(THEME_ARG),
  appName: readStringArg(NAME_ARG),

  onInit: (handler) => {
    if (typeof handler !== 'function') return;
    ipcRenderer.on('splash:init', (_event, init) => handler(init));
  },

  onProgress: (handler) => {
    if (typeof handler !== 'function') return;
    ipcRenderer.on('splash:progress', (_event, update) => handler(update));
  },
});
