import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

class FakeContents extends EventEmitter {
  loadURL = vi.fn(async () => {});
  isDestroyed = () => false;
}
const app = new EventEmitter();
const all: FakeContents[] = [];
vi.mock('electron', () => ({ app, webContents: { getAllWebContents: () => all } }));

const { NETWORK_SERVICE, watchChildProcesses } = await import('./childProcesses.ts');
watchChildProcesses();

const PAGE = 'file:///app/out/renderer/index.html';
function contents(): FakeContents {
  const c = new FakeContents();
  all.push(c);
  app.emit('web-contents-created', {}, c);
  return c;
}
const navigate = (c: FakeContents, url: string, frame: { isMainFrame?: boolean; isSameDocument?: boolean } = {}) =>
  c.emit('did-start-navigation', { url, isMainFrame: frame.isMainFrame ?? true, isSameDocument: frame.isSameDocument ?? false });
const serviceGone = (serviceName: string, reason = 'clean-exit') =>
  app.emit('child-process-gone', {}, { type: 'Utility', reason, exitCode: 0, serviceName, name: 'Network Service' });

describe('watchChildProcesses', () => {
  // CI: Chromium's 15 s no-connection exit is a clean exit, and the pending load never reports failure.
  it('restarts a load the network service took down, whatever the exit reason', () => {
    const pending = contents();
    navigate(pending, PAGE);
    serviceGone(NETWORK_SERVICE);
    expect(pending.loadURL).toHaveBeenCalledWith(PAGE);
  });

  it('keeps a superseded load pending until loading stops', () => {
    const c = contents();
    navigate(c, 'file:///old.html');
    navigate(c, PAGE);
    serviceGone(NETWORK_SERVICE, 'crashed');
    expect(c.loadURL).toHaveBeenCalledWith(PAGE);
  });

  it('leaves finished loads, subframe and same-document navigations, and other services alone', () => {
    const finished = contents();
    navigate(finished, PAGE);
    finished.emit('did-stop-loading');
    const subframe = contents();
    navigate(subframe, 'file:///frame.html', { isMainFrame: false });
    const sameDocument = contents();
    navigate(sameDocument, `${PAGE}#settings`, { isSameDocument: true });
    const gpuPending = contents();
    navigate(gpuPending, PAGE);
    serviceGone('viz.mojom.VizMain', 'crashed');
    expect(gpuPending.loadURL).not.toHaveBeenCalled();
    serviceGone(NETWORK_SERVICE);
    for (const c of [finished, subframe, sameDocument]) expect(c.loadURL).not.toHaveBeenCalled();
  });
});
