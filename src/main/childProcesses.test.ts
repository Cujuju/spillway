import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class FakeContents extends EventEmitter {
  loadURL = vi.fn(async () => {});
}
let servicePid: number | null = 100;
const app = Object.assign(new EventEmitter(), {
  getAppMetrics: () => (servicePid === null ? [] : [{ pid: servicePid, type: 'Utility', serviceName: 'network.mojom.NetworkService' }]),
});
vi.mock('electron', () => ({ app }));

const { NETWORK_SERVICE_CHECK_MS, watchChildProcesses } = await import('./childProcesses.ts');
watchChildProcesses();

const PAGE = 'file:///app/out/renderer/index.html';
function contents(): FakeContents {
  const c = new FakeContents();
  app.emit('web-contents-created', {}, c);
  return c;
}
const navigate = (c: FakeContents, url: string, frame: { isMainFrame?: boolean; isSameDocument?: boolean } = {}) =>
  c.emit('did-start-navigation', { url, isMainFrame: frame.isMainFrame ?? true, isSameDocument: frame.isSameDocument ?? false });
const tick = () => vi.advanceTimersByTime(NETWORK_SERVICE_CHECK_MS);
const created: FakeContents[] = [];
const track = (c: FakeContents) => { created.push(c); return c; };

describe('watchChildProcesses', () => {
  beforeEach(() => { vi.useFakeTimers(); servicePid = 100; });
  afterEach(() => { for (const c of created.splice(0)) c.emit('destroyed'); vi.useRealTimers(); });

  // CI: the service exits on Chromium's no-connection timeout (no child-process-gone) and a new one replaces it.
  it('restarts a load once the network service it waited on is replaced', () => {
    const pending = track(contents());
    navigate(pending, PAGE);
    tick();
    expect(pending.loadURL).not.toHaveBeenCalled();
    servicePid = 200;
    tick();
    expect(pending.loadURL).toHaveBeenCalledExactlyOnceWith(PAGE);
    tick();
    expect(pending.loadURL).toHaveBeenCalledOnce();
  });

  it('waits on the first service when none ran at the start, and through a gap with none', () => {
    servicePid = null;
    const early = track(contents());
    navigate(early, PAGE);
    servicePid = 100;
    tick();
    servicePid = null;
    tick();
    servicePid = 100;
    tick();
    expect(early.loadURL).not.toHaveBeenCalled();
  });

  it('keeps a superseded load pending until loading stops', () => {
    const c = track(contents());
    navigate(c, 'file:///old.html');
    navigate(c, PAGE);
    servicePid = 200;
    tick();
    expect(c.loadURL).toHaveBeenCalledExactlyOnceWith(PAGE);
  });

  it('leaves finished and destroyed loads, subframes and same-document navigations alone', () => {
    const finished = track(contents());
    navigate(finished, PAGE);
    finished.emit('did-stop-loading');
    const destroyed = contents();
    navigate(destroyed, PAGE);
    destroyed.emit('destroyed');
    const subframe = track(contents());
    navigate(subframe, 'file:///frame.html', { isMainFrame: false });
    const sameDocument = track(contents());
    navigate(sameDocument, `${PAGE}#settings`, { isSameDocument: true });
    servicePid = 200;
    tick();
    for (const c of [finished, destroyed, subframe, sameDocument]) expect(c.loadURL).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
