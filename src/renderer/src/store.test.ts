import { afterEach, describe, expect, it, vi } from 'vitest';
import { createComputed, createRoot } from 'solid-js';
import { unwrap } from 'solid-js/store';
import type { AppSettings } from '@shared/settings';
import type { LogLine, ProxyStatus } from '@shared/types';
import { api, cred, mockActivityEvents, snap, stubWindow, store } from './store.fixture';

const { initStore, logs, retryStartup, setLogs, setSnapshot, settings, settingsError, shownText, snapshot, storeStartup, updateSettings, updateTrayIconOptions } = store;

describe('settings IPC serialization', () => {
  it('persists a placed chart when retained panel specs come from the reactive store', async () => {
    const board = settings().activity.board;
    const id = 'added-chart';
    const spec = { kind: 'accounts', metric: 'requests' } as const;
    const tiles = { kind: 'split', dir: 'column', sizes: [1, 1], children: [structuredClone(unwrap(board.tiles)), { kind: 'tile', id }] };
    const panels = { ...board.panels, [id]: spec };

    await updateSettings((draft) => { draft.activity.board = { version: board.version, tiles, panels, heightPx: board.heightPx }; });

    expect(settings().activity.board.tiles).toEqual(tiles);
    expect(settings().activity.board.panels).toEqual(panels);
    expect(settings().activity.board.panels[id]).toEqual(spec);
    expect(settingsError()).toBeNull();
  });
  it('keeps a threshold edit when its override is disabled before the save completes', async () => {
    const before = structuredClone(unwrap(settings().trayIcons));
    const warnAt = before.warnAtPercentUsed - 1;
    let releaseSave!: () => void;
    const pendingSave = new Promise<void>((resolve) => { releaseSave = resolve; });
    const save = api.setSettings;
    const ipc = vi.spyOn(api, 'setSettings').mockImplementation(async (draft) => {
      await pendingSave;
      return save(draft);
    });
    try {
      const edit = updateTrayIconOptions((options) => { options.warnAtPercentUsed = warnAt; });
      const disable = updateTrayIconOptions((options) => { options.warnColorEnabled = false; });
      releaseSave();
      await Promise.all([edit, disable]);
      expect(settings().trayIcons).toMatchObject({ warnAtPercentUsed: warnAt, warnColorEnabled: false });
    } finally {
      ipc.mockRestore();
      await updateSettings((d) => { d.trayIcons = before; });
    }
  });
});

describe('overlapping settings saves', () => {
  it('keep every edit, in order, even after one fails', async () => {
    const before = structuredClone(unwrap(settings()));
    vi.spyOn(api, 'setSettings').mockRejectedValueOnce(new Error('disk full'));
    try {
      await Promise.all([
        updateSettings((d) => { d.general.closeToTray = !before.general.closeToTray; }),
        updateSettings((d) => { d.dashboard.drainLookbackHours = 48; }),
        updateSettings((d) => { d.general.sidebarCollapsed = !before.general.sidebarCollapsed; }),
        updateSettings((d) => { d.dashboard.drainLookbackHours += 1; }),
      ]);
      expect(settings().general).toMatchObject({ closeToTray: before.general.closeToTray, sidebarCollapsed: !before.general.sidebarCollapsed });
      expect(settings().dashboard.drainLookbackHours).toBe(49);
      expect(settingsError()).toBeNull();
    } finally {
      await updateSettings((d) => { Object.assign(d, before); });
    }
  });
});

describe('failed settings saves', () => {
  it('resolve, keep the saved settings, and report why until a save succeeds', async () => {
    const before = settings().general.sidebarCollapsed;
    vi.spyOn(api, 'setSettings').mockRejectedValueOnce(new Error('disk full'));

    await expect(updateSettings((d) => { d.general.sidebarCollapsed = !before; })).resolves.toBeUndefined();
    expect(settings().general.sidebarCollapsed).toBe(before);
    expect(settingsError()).toBe('disk full');

    await updateSettings((d) => { d.general.sidebarCollapsed = !before; });
    expect(settings().general.sidebarCollapsed).toBe(!before);
    expect(settingsError()).toBeNull();
  });
});

it('masks displayed log text according to Show emails while preserving the raw diagnostic line', async () => {
  const previous = logs();
  const showEmails = settings().dashboard.showEmails;
  const text = 'auth file changed: claude-person@example.com.json';
  setLogs([{ at: '2026-11-03T12:00:00Z', stream: 'stdout', text }]);
  try {
    await updateSettings((d) => { d.dashboard.showEmails = false; });
    expect(shownText(logs()[0]!.text)).toBe('auth file changed: •••@example.com.json');
    await updateSettings((d) => { d.dashboard.showEmails = true; });
    expect(shownText(logs()[0]!.text)).toBe(text);
    expect(logs()[0]!.text).toBe(text);
  } finally {
    setLogs(previous);
    await updateSettings((d) => { d.dashboard.showEmails = showEmails; });
  }
});

it('loads compaction progress at startup while the writer cannot answer space queries', async () => {
  vi.useFakeTimers();
  mockActivityEvents();
  const previous = store.activityCompaction();
  const total = 1024;
  const copying = { ...previous, state: 'compacting' as const, done: total, total };
  const state = vi.spyOn(window.api, 'activityCompactionState').mockResolvedValue(copying);
  const status = vi.spyOn(window.api, 'activityCompactionStatus').mockReturnValue(new Promise(() => {}));
  try {
    await initStore();
    expect(store.activityCompaction()).toEqual(copying);
    expect(status).not.toHaveBeenCalled();
  } finally {
    store.setActivityCompaction(previous);
    state.mockRestore();
    status.mockRestore();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    stubWindow();
  }
});

describe('events that arrive while startup still reads', () => {
  const status = (state: string) => ({ state }) as unknown as ProxyStatus;
  const line = (text: string): LogLine => ({ at: '', stream: 'stdout', text });

  /** Startup with every read answered except the usage history. */
  async function startHeld(reads: Record<string, unknown>) {
    vi.useFakeTimers();
    const { log } = mockActivityEvents();
    const listeners: Record<string, (payload: unknown) => void> = {};
    for (const name of ['onSnapshot', 'onUsageError', 'onProxyStatus', 'onTaskbarDark', 'onSettings', 'onEarlyResetDismissals']) {
      Object.assign(api, { [name]: (cb: (payload: unknown) => void) => { listeners[name] = cb; return () => {}; } });
    }
    for (const [name, value] of Object.entries(reads)) Object.assign(api, { [name]: async () => value });
    let release!: () => void;
    Object.assign(api, { usageHistory: () => new Promise((resolve) => { release = () => resolve([]); }) });
    const started = initStore();
    await vi.advanceTimersByTimeAsync(0);
    return { log, emit: (name: string, payload: unknown) => listeners[name]?.(payload), finish: () => { release(); return started; } };
  }

  afterEach(() => {
    setLogs([]);
    setSnapshot(null);
    store.setUsageError(null);
    store.setProxyStatus(null);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    stubWindow();
  });

  it('keeps a newer dismissal while a sibling startup read is pending', async () => {
    const { emit, finish } = await startHeld({ earlyResetDismissals: [] });
    const dismissals = [{ provider: 'claude', accountKey: 'c', windowKey: 'seven_day', resetAt: 100, dismissedAt: 50 }];
    emit('onEarlyResetDismissals', dismissals);
    await finish();
    expect(storeStartup().status).toBe('ready');
    expect(store.earlyResetDismissals()).toEqual(dismissals);
  });

  it('keeps them over the older reads, and each log line once', async () => {
    const before = structuredClone(unwrap(settings()));
    const newer = structuredClone(before);
    newer.general.sidebarCollapsed = !before.general.sidebarCollapsed;
    const { log, emit, finish } = await startHeld({
      proxyStatus: status('starting'), usageLatest: { snapshot: null, error: 'not polled yet' }, taskbarDark: true,
      getSettings: before, proxyLogs: [line('before'), line('both')],
    });
    emit('onProxyStatus', status('running'));
    emit('onSnapshot', snap(cred('late', 10)));
    emit('onTaskbarDark', false);
    emit('onSettings', newer);
    log(line('both'));
    log(line('after'));
    await finish();

    expect(storeStartup()).toEqual({ status: 'ready' });
    expect(store.proxyStatus()).toEqual(status('running'));
    expect(snapshot()?.credentials.map((c) => c.id)).toEqual(['late']);
    expect(store.usageError()).toBeNull();
    expect(store.taskbarDark()).toBe(false);
    expect(settings().general.sidebarCollapsed).toBe(newer.general.sidebarCollapsed);
    expect(logs().map((l) => l.text)).toEqual(['before', 'both', 'after']);
    store.setSettingsSignal(before);
  });

  it('repeats no log line when the read is ahead of the events', async () => {
    const { log, finish } = await startHeld({ proxyLogs: [line('before'), line('both'), line('not sent yet')] });
    log(line('both'));
    await finish();
    expect(logs().map((l) => l.text)).toEqual(['before', 'both', 'not sent yet']);
  });

  it('shows a usage error beside the snapshot that was read', async () => {
    const { emit, finish } = await startHeld({ usageLatest: { snapshot: snap(cred('read', 10)), error: null } });
    emit('onUsageError', 'offline');
    await finish();
    expect(store.usageError()).toBe('offline');
    expect(snapshot()?.credentials.map((c) => c.id)).toEqual(['read']);
  });
});

it('retries a failed startup read without registering the listeners again', async () => {
  vi.useFakeTimers();
  mockActivityEvents();
  const failure = new Error('settings unavailable');
  const getSettings = vi.spyOn(window.api, 'getSettings').mockRejectedValueOnce(failure);
  const usageLatest = vi.spyOn(window.api, 'usageLatest');
  const onOpenSettings = vi.spyOn(window.api, 'onOpenSettings');
  const onSnapshot = vi.spyOn(window.api, 'onSnapshot');
  const onProxyLog = vi.spyOn(window.api, 'onProxyLog');
  const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(initStore()).resolves.toBeUndefined();
    expect(storeStartup()).toEqual({ status: 'error', message: failure.message });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(onSnapshot).toHaveBeenCalledTimes(1);
    expect(onProxyLog).toHaveBeenCalledTimes(1);

    // An event before the retry is older than what the retry reads.
    onSnapshot.mock.calls[0]![0](snap(cred('older', 10)));
    usageLatest.mockResolvedValueOnce({ snapshot: snap(cred('newer', 10)), error: null });
    await retryStartup();
    expect(storeStartup()).toEqual({ status: 'ready' });
    expect(snapshot()?.credentials.map((c) => c.id)).toEqual(['newer']);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(onSnapshot).toHaveBeenCalledTimes(1);
    expect(onProxyLog).toHaveBeenCalledTimes(1);
  } finally {
    getSettings.mockRestore();
    usageLatest.mockRestore();
    onOpenSettings.mockRestore();
    onSnapshot.mockRestore();
    onProxyLog.mockRestore();
    logError.mockRestore();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    stubWindow();
  }
});

describe('proxy log batching', () => {
  const logLimit = 2_000;
  const makeLine = (i: number): LogLine => ({ at: '', stream: 'stdout', text: String(i) });

  async function startLogStore() {
    vi.useFakeTimers();
    const events = mockActivityEvents();
    const frames = new Map<number, FrameRequestCallback>();
    let id = 0;
    const request = vi.fn((callback: FrameRequestCallback) => { frames.set(++id, callback); return id; });
    const cancel = vi.fn((frame: number) => { frames.delete(frame); });
    vi.stubGlobal('requestAnimationFrame', request);
    vi.stubGlobal('cancelAnimationFrame', cancel);
    await initStore();
    const runFrame = () => {
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(0);
    };
    return { ...events, request, cancel, runFrame };
  }

  afterEach(() => {
    setLogs([]);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    stubWindow();
  });

  it('publishes a burst once per frame, in order and within the log limit', async () => {
    const { log, request, runFrame } = await startLogStore();
    const existing = Array.from({ length: logLimit }, (_, i) => makeLine(i));
    const burst = [makeLine(logLimit), makeLine(logLimit + 1), makeLine(logLimit + 2)];
    setLogs(existing);
    const observe = vi.fn();
    createRoot((dispose) => {
      try {
        createComputed(() => observe(logs()));
        for (const line of burst) log(line);
        expect(observe).toHaveBeenCalledTimes(1);
        expect(request).toHaveBeenCalledTimes(1);

        runFrame();
        expect(observe).toHaveBeenCalledTimes(2);
        expect(logs()).toHaveLength(logLimit);
        expect(logs()).toEqual([...existing.slice(burst.length), ...burst]);
        expect(logs()[0]).toBe(existing[burst.length]);
      } finally { dispose(); }
    });
  });

  it('cancels pre-clear lines and lets subsequent lines wait for their own frame', async () => {
    const { log, request, cancel, runFrame } = await startLogStore();
    setLogs([makeLine(0)]);
    log(makeLine(1));
    setLogs([]);
    expect(cancel).toHaveBeenCalledWith(request.mock.results[0]!.value);
    expect(logs()).toEqual([]);

    const afterClear = makeLine(2);
    log(afterClear);
    request.mock.calls[0]![0](0);
    expect(logs()).toEqual([]);
    runFrame();
    expect(logs()).toEqual([afterClear]);
  });

  it('keeps the latest lines during hidden overflow and flushes them on reveal', async () => {
    const { doc, log, request, show, runFrame } = await startLogStore();
    const listen = vi.spyOn(doc, 'addEventListener');
    try {
      await initStore();
      expect(listen).not.toHaveBeenCalled();
      const incoming = Array.from({ length: 2 * logLimit + 7 }, (_, i) => makeLine(i));
      log(incoming[0]!);
      show(false);
      for (const line of incoming.slice(1)) log(line);
      runFrame();
      expect(request).toHaveBeenCalledTimes(1);
      expect(logs()).toEqual([]);

      show(true);
      expect(logs()).toEqual(incoming.slice(-logLimit));
      const revealed = logs();
      runFrame();
      expect(logs()).toBe(revealed);
    } finally { listen.mockRestore(); }
  });

  it('batches in a microtask when animation frames are unavailable', async () => {
    const { log } = await startLogStore();
    vi.stubGlobal('requestAnimationFrame', undefined);
    log(makeLine(0));
    setLogs(() => []);
    const first = makeLine(1);
    const second = makeLine(2);
    log(first);
    log(second);
    expect(logs()).toEqual([]);
    await Promise.resolve();
    expect(logs()).toEqual([first, second]);
  });
});

// Keyed lists (<For>) keep a row, and its local state, only while its item keeps its identity.
describe('store keeps object identity across updates', () => {
  it('snapshot: each credential survives a poll, even reordered', () => {
    setSnapshot(snap(cred('a', 10), cred('b', 20)));
    const [a, b] = snapshot()!.credentials;
    setSnapshot(snap(cred('b', 25), cred('a', 10)));
    const [first, second] = snapshot()!.credentials;
    expect(first).toBe(b);
    expect(second).toBe(a);
    expect(first?.windows[0]?.usedPercent).toBe(25);
  });

  it('settings: tray items survive a save that edits one of them', async () => {
    const before = [...settings().trayIcons.items];
    expect(before.length).toBeGreaterThan(1);
    await updateSettings((d) => void (d.trayIcons.items[0]!.look = { ...d.trayIcons.items[0]!.look, color: '#123456' }));
    const after = settings().trayIcons.items;
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[0]?.look.color).toBe('#123456');
  });
});

describe('catching up after the event stream reopened', () => {
  const status = (state: string) => ({ state }) as unknown as ProxyStatus;
  const line = (text: string): LogLine => ({ at: '', stream: 'stdout', text });

  /** A started store beside a server whose events the test can drop. */
  async function startConnected() {
    vi.useFakeTimers();
    const { log } = mockActivityEvents();
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const on = (name: string) => (cb: (payload: never) => void) => {
      const set = listeners.get(name) ?? new Set();
      listeners.set(name, set.add(cb as (payload: unknown) => void));
      return () => set.delete(cb as (payload: unknown) => void);
    };
    const emit = (name: string, payload?: unknown) => { for (const cb of listeners.get(name) ?? []) cb(payload); };
    const server = { settings: structuredClone(unwrap(settings())) as AppSettings, status: status('running'), logs: [line('before')] };
    const { setSettings } = api;
    Object.assign(api, {
      onSettings: on('settings'), onProxyStatus: on('status'), onResync: on('resync'),
      getSettings: async () => structuredClone(server.settings), proxyStatus: async () => server.status, proxyLogs: async () => [...server.logs],
      setSettings: async (next: AppSettings) => { server.settings = await setSettings(next); return server.settings; },
    });
    await initStore();
    const close = () => {
      api.setSettings = setSettings;
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      stubWindow();
    };
    return { server, emit, log, close };
  }

  it('re-reads missed state, and the next save keeps settings changed meanwhile', async () => {
    const { server, emit, close } = await startConnected();
    try {
      const { showEmails } = server.settings.dashboard;
      const { sidebarCollapsed } = server.settings.general;
      server.settings.dashboard.showEmails = !showEmails;
      server.status = status('crashed');
      server.logs = [line('before'), line('missed')];

      emit('resync');
      // Saved before the reads finish.
      await updateSettings((d) => { d.general.sidebarCollapsed = !sidebarCollapsed; });
      expect(server.settings.dashboard.showEmails).toBe(!showEmails);
      expect(server.settings.general.sidebarCollapsed).toBe(!sidebarCollapsed);
      await vi.waitFor(() => expect(store.proxyStatus()).toEqual(status('crashed')));
      expect(settings().dashboard.showEmails).toBe(!showEmails);
      expect(logs().map((l) => l.text)).toEqual(['before', 'missed']);
      expect(storeStartup()).toEqual({ status: 'ready' });
    } finally { close(); }
  });

  it('saves nothing over settings it could not read again', async () => {
    const { server, emit, close } = await startConnected();
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { showEmails } = server.settings.dashboard;
      server.settings.dashboard.showEmails = !showEmails;
      const read = api as unknown as { getSettings(): Promise<AppSettings> };
      const { getSettings } = read;
      read.getSettings = async () => { throw new Error('offline'); };
      emit('resync');
      await updateSettings((d) => { d.general.sidebarCollapsed = !d.general.sidebarCollapsed; });
      expect(settingsError()).toBe('offline');
      expect(server.settings.dashboard.showEmails).toBe(!showEmails);

      read.getSettings = getSettings;
      await updateSettings((d) => { d.general.sidebarCollapsed = !d.general.sidebarCollapsed; });
      expect(settingsError()).toBeNull();
      expect(server.settings.dashboard.showEmails).toBe(!showEmails);
    } finally { logError.mockRestore(); close(); }
  });

  it('keeps events and log lines that arrive while it reads', async () => {
    const { server, emit, log, close } = await startConnected();
    try {
      const answers: (() => void)[] = [];
      const held = <T>(value: T) => () => new Promise<T>((resolve) => { answers.push(() => resolve(value)); });
      const newer = structuredClone(server.settings);
      newer.general.sidebarCollapsed = !newer.general.sidebarCollapsed;
      Object.assign(api, {
        getSettings: held(structuredClone(server.settings)), proxyStatus: held(status('stopped')), proxyLogs: held([line('before'), line('both')]),
      });

      emit('resync');
      emit('status', status('running again'));
      emit('settings', newer);
      log(line('both'));
      log(line('after'));
      for (const answer of answers) answer();
      await vi.advanceTimersByTimeAsync(0);

      expect(store.proxyStatus()).toEqual(status('running again'));
      expect(settings().general.sidebarCollapsed).toBe(newer.general.sidebarCollapsed);
      expect(logs().map((l) => l.text)).toEqual(['before', 'both', 'after']);
    } finally { close(); }
  });

  it('ignores an earlier catch-up that answers after a later one', async () => {
    const { emit, close } = await startConnected();
    try {
      const answers: ((value: ProxyStatus) => void)[] = [];
      Object.assign(api, { proxyStatus: () => new Promise<ProxyStatus>((resolve) => { answers.push(resolve); }) });
      emit('resync');
      emit('resync');
      answers[1]!(status('newest'));
      await vi.advanceTimersByTimeAsync(0);
      answers[0]!(status('older'));
      await vi.advanceTimersByTimeAsync(0);
      expect(store.proxyStatus()).toEqual(status('newest'));
    } finally { close(); }
  });
});
