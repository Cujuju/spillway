import { createComponent, createEffect, createRoot, ErrorBoundary } from 'solid-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LAZY_IMPORT_MAX_RETRIES, LAZY_IMPORT_RETRY_BASE_MS, lazyRetry, preloadAtIdle, recordStylesheetLinkError, resetLazyRetryState, retryDynamicImport } from './lazyRetry';

describe('retryDynamicImport', () => {
  beforeEach(() => {
    resetLazyRetryState();
    vi.useFakeTimers();
  });
  afterEach(() => {
    resetLazyRetryState();
    vi.useRealTimers();
  });

  it('returns immediately when the first load succeeds', async () => {
    const loader = vi.fn().mockResolvedValue('ok');
    await expect(retryDynamicImport(loader)).resolves.toBe('ok');
    expect(loader).toHaveBeenCalledOnce();
  });

  it('retries transient failures with linear backoff and resolves on recovery', async () => {
    const loader = vi.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'))
      .mockResolvedValueOnce('recovered');
    const pending = retryDynamicImport(loader);

    await vi.advanceTimersByTimeAsync(LAZY_IMPORT_RETRY_BASE_MS);
    expect(loader).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(LAZY_IMPORT_RETRY_BASE_MS * 2);
    await expect(pending).resolves.toBe('recovered');
    expect(loader).toHaveBeenCalledTimes(LAZY_IMPORT_MAX_RETRIES + 1);
  });

  it('rethrows once retries are exhausted', async () => {
    const err = new TypeError('net::ERR_NETWORK_CHANGED');
    const loader = vi.fn().mockRejectedValue(err);
    const pending = retryDynamicImport(loader);
    const assertion = expect(pending).rejects.toBe(err);

    await vi.runAllTimersAsync();
    await assertion;
    expect(loader).toHaveBeenCalledTimes(LAZY_IMPORT_MAX_RETRIES + 1);
  });

  it('does not retry Vite CSS preload failures in-place so a route never resolves unstyled', async () => {
    const err = new Error('Unable to preload CSS for file:///app/assets/Help.css');
    const loader = vi.fn().mockRejectedValue(err);
    await expect(retryDynamicImport(loader)).rejects.toBe(err);
    expect(loader).toHaveBeenCalledOnce();
  });
});

describe('lazyRetry', () => {
  beforeEach(() => resetLazyRetryState());
  afterEach(() => resetLazyRetryState());

  it('waits for the current import and another idle turn, and stops on disposal', async () => {
    const idle = vi.fn((_run: () => void) => 1);
    const cancel = vi.fn();
    vi.stubGlobal('requestIdleCallback', idle);
    vi.stubGlobal('cancelIdleCallback', cancel);
    try {
      let resolve!: () => void;
      const pending = new Promise<void>(done => { resolve = done; });
      const first = lazyRetry(async () => { await pending; return { default: () => '' }; });
      const second = { preload: vi.fn(async () => {}) };
      const dispose = createRoot(stop => { preloadAtIdle([first, second]); return stop; });
      idle.mock.calls[0]![0]();
      expect(idle).toHaveBeenCalledOnce();
      resolve();
      await new Promise(done => setImmediate(done));
      expect(idle).toHaveBeenCalledTimes(2);
      dispose();
      expect(cancel).toHaveBeenCalledWith(1);
      expect(second.preload).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('shares a speculative import without mounting or restoring scroll until navigation', async () => {
    const render = vi.fn(() => 'rendered');
    const loader = vi.fn(async () => ({ default: render }));
    const onReady = vi.fn();
    const Lazy = lazyRetry(loader, { onReady });
    await Promise.all([Lazy.preload(), Lazy.preload()]);
    expect(render).not.toHaveBeenCalled();
    expect(onReady).not.toHaveBeenCalled();
    createRoot((dispose) => {
      const output = Lazy() as unknown as () => unknown;
      expect(output()).toBe('rendered');
      dispose();
    });
    expect(loader).toHaveBeenCalledOnce();
    expect(onReady).toHaveBeenCalledOnce();
  });

  it('invokes onReady only after a cold import resolves, and immediately on warm mounts', async () => {
    let resolveModule!: (value: { default: () => string }) => void;
    const loader = vi.fn(() => new Promise<{ default: () => string }>((r) => { resolveModule = r; }));
    const onReady = vi.fn();
    const Lazy = lazyRetry(loader, { onReady });

    let disposeCold!: () => void;
    let output!: () => unknown;
    createRoot((dispose) => {
      disposeCold = dispose;
      output = Lazy() as unknown as () => unknown;
    });

    expect(output()).toBeUndefined();
    expect(onReady).not.toHaveBeenCalled();

    resolveModule({ default: () => 'rendered' });
    await vi.waitFor(() => expect(output()).toBe('rendered'));
    expect(onReady).toHaveBeenCalledOnce();
    disposeCold();

    // Warm mount renders synchronously and notifies onReady without calling loader again.
    let warmOutput!: () => unknown;
    createRoot((dispose) => {
      warmOutput = Lazy() as unknown as () => unknown;
      dispose();
    });
    expect(warmOutput()).toBe('rendered');
    expect(onReady).toHaveBeenCalledTimes(2);
    expect(loader).toHaveBeenCalledOnce();
  });

  it('retains Vite CSS preload failures across unmount and across other unloaded views', async () => {
    let rejectModule!: (err: Error) => void;
    const requestsLoader = vi.fn(() => new Promise<{ default: () => string }>((_r, rej) => { rejectModule = rej; }));
    const tracesLoader = vi.fn<() => Promise<{ default: () => string }>>().mockResolvedValue({ default: () => 'traces' });
    const Requests = lazyRetry(requestsLoader);
    const Traces = lazyRetry(tracesLoader);

    // Mount Requests and navigate away before a shared CSS preload rejects.
    createRoot((dispose) => {
      Requests();
      dispose();
    });
    const cssErr = new Error('Unable to preload CSS for file:///app/assets/activityTransport.css');
    rejectModule(cssErr);
    await new Promise((r) => setImmediate(r));

    // Neither reopening Requests nor opening another unloaded view (Traces) retries into Vite's poisoned cache.
    for (const View of [Requests, Traces]) {
      expect(() => {
        createRoot((dispose) => {
          const out = View() as unknown as () => unknown;
          try {
            out();
          } finally {
            dispose();
          }
        });
      }).toThrow(cssErr);
    }
    expect(requestsLoader).toHaveBeenCalledOnce();
    expect(tracesLoader).not.toHaveBeenCalled();
  });

  it('blocks and refuses to cache a second view as soon as a stylesheet link errors before the first import settles', async () => {
    let resolveTraces!: (value: { default: () => string }) => void;
    const requestsLoader = vi.fn(() => new Promise<{ default: () => string }>(() => {}));
    const tracesLoader = vi.fn(() => new Promise<{ default: () => string }>((r) => { resolveTraces = r; }));
    const Requests = lazyRetry(requestsLoader);
    const Traces = lazyRetry(tracesLoader);

    // Requests and Traces are both in-flight when a shared stylesheet link fails before Requests rejects.
    let disposeRequests!: () => void;
    let disposeTraces!: () => void;
    let caught: unknown;
    let tracesOutput!: () => unknown;
    createRoot((dispose) => {
      disposeRequests = dispose;
      Requests();
    });
    createRoot((dispose) => {
      disposeTraces = dispose;
      tracesOutput = createComponent(ErrorBoundary, {
        fallback: (err: unknown) => {
          caught = err;
          return 'fallback';
        },
        get children() {
          return Traces();
        },
      }) as unknown as () => unknown;
      tracesOutput();
    });

    recordStylesheetLinkError({ tagName: 'LINK', rel: 'stylesheet', href: 'file:///app/assets/activityTransport.css' });
    // Even if Traces's JS import resolves right after, ErrorBoundary catches the CSS failure and nothing is cached.
    resolveTraces({ default: () => 'traces' });
    await vi.waitFor(() => expect(caught).toBeInstanceOf(Error));
    expect((caught as Error).message).toMatch(/Unable to preload CSS/);

    disposeRequests();
    disposeTraces();

    // Opening Traces again still surfaces the error to ErrorBoundary rather than serving a cached component.
    let reopenCaught: unknown;
    let disposeReopen!: () => void;
    createRoot((dispose) => {
      disposeReopen = dispose;
      const out = createComponent(ErrorBoundary, {
        fallback: (err: unknown) => {
          reopenCaught = err;
          return 'fallback';
        },
        get children() {
          return Traces();
        },
      }) as unknown as () => unknown;
      createEffect(() => {
        const value = out();
        if (typeof value === 'function') (value as () => unknown)();
      });
    });
    disposeReopen();
    expect((reopenCaught as Error)?.message).toMatch(/Unable to preload CSS/);
    expect(tracesLoader).toHaveBeenCalledOnce();
  });
});
