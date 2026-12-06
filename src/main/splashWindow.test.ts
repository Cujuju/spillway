import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeWindow extends EventEmitter {
  showInactive: ReturnType<typeof vi.fn>;
  paint: { resolve: () => void; reject: (e: Error) => void };
}

const windows: FakeWindow[] = [];

vi.mock('electron', () => ({
  nativeTheme: { shouldUseDarkColors: false },
  BrowserWindow: class extends EventEmitter {
    showInactive = vi.fn();
    paint = { resolve: () => {}, reject: (_: Error) => {} };
    webContents = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      executeJavaScript: () => new Promise<void>((resolve, reject) => { this.paint = { resolve, reject }; }),
    });
    constructor() { super(); windows.push(this as unknown as FakeWindow); }
    loadFile = vi.fn(async () => {});
    isDestroyed = () => false;
    close = () => { this.emit('close'); };
    moveAbove = vi.fn();
  },
}));

const { openSplashWindow } = await import('./splashWindow.ts');

function open() {
  const onShown = vi.fn();
  const splash = openSplashWindow({
    splashDir: '/none', profileDir: '/none', mode: 'app', startAt: 0, icon: '', appName: 'Spillway', onShown,
  });
  const win = windows.at(-1)!;
  (win as unknown as { webContents: EventEmitter }).webContents.emit('did-finish-load');
  return { splash, win, onShown };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('openSplashWindow', () => {
  beforeEach(() => { windows.length = 0; });

  it('shows once painted', async () => {
    const { win, onShown } = open();
    win.paint.resolve();
    await flush();
    expect(win.showInactive).toHaveBeenCalledOnce();
    expect(onShown).toHaveBeenCalledOnce();
  });

  // #511: the paint wait rejects during WebContents teardown, when isDestroyed() is still false.
  it('never shows when the paint wait rejects or the splash is closing', async () => {
    const rejected = open();
    rejected.win.paint.reject(new Error('Render frame was disposed'));
    const closed = open();
    closed.splash.close();
    closed.win.paint.resolve();
    await flush();
    for (const { win, onShown } of [rejected, closed]) {
      expect(win.showInactive).not.toHaveBeenCalled();
      expect(onShown).not.toHaveBeenCalled();
    }
  });
});
