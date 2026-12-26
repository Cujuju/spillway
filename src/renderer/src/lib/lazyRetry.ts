// Retries transient dynamic-import failures without Suspense, so page createResource loads never blank the route.
import { createComponent, createMemo, createSignal, onCleanup, untrack, type Component, type JSX } from 'solid-js';

/** Transient OS network-change bursts settle within a few hundred milliseconds. */
export const LAZY_IMPORT_MAX_RETRIES = 2;
export const LAZY_IMPORT_RETRY_BASE_MS = 250;
/** Vite marks failed CSS preloads as seen in its closure, so retrying in-place skips the stylesheet. */
const VITE_CSS_PRELOAD_ERROR = /Unable to preload CSS/i;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const isUnrecoverablePreloadError = (error: unknown): boolean =>
  error instanceof Error && VITE_CSS_PRELOAD_ERROR.test(error.message);

/** Vite's preload `seen` cache is document-wide, so one failed CSS preload poisons later lazy views too. */
let documentCssPreloadError: unknown;

/** Records a failed `<link rel="stylesheet">` load before Vite's target-phase handler marks it seen. */
export function recordStylesheetLinkError(target: { tagName?: string; rel?: string; href?: string } | null): void {
  if (target?.tagName?.toUpperCase() !== 'LINK' || target.rel !== 'stylesheet') return;
  documentCssPreloadError ??= new Error(`Unable to preload CSS for ${target.href || 'stylesheet'}`);
}

if (typeof document !== 'undefined') {
  // Capture phase runs on document before target-phase listeners on <link>, closing the race with Vite's preload cache.
  document.addEventListener('error', (event) => {
    recordStylesheetLinkError(event.target as { tagName?: string; rel?: string; href?: string } | null);
  }, true);
}

/** Test hook to clear document-wide CSS preload failure state between cases. */
export function resetLazyRetryState(): void {
  documentCssPreloadError = undefined;
}

/** Retries a dynamic module import on transient failure with linear backoff before rethrowing. */
export async function retryDynamicImport<T>(
  loader: () => Promise<T>,
  retries = LAZY_IMPORT_MAX_RETRIES,
  baseDelayMs = LAZY_IMPORT_RETRY_BASE_MS,
): Promise<T> {
  if (documentCssPreloadError !== undefined) throw documentCssPreloadError;
  let attempt = 0;
  for (;;) {
    try {
      const result = await loader();
      if (documentCssPreloadError !== undefined) throw documentCssPreloadError;
      return result;
    } catch (error) {
      if (documentCssPreloadError !== undefined) throw documentCssPreloadError;
      if (isUnrecoverablePreloadError(error)) {
        documentCssPreloadError = error;
        throw error;
      }
      if (attempt >= retries) throw error;
      attempt += 1;
      await wait(baseDelayMs * attempt);
    }
  }
}

export interface LazyRetryOptions {
  /** Called once the lazy component has mounted (synchronously on warm loads, or after fetch on cold loads). */
  onReady?: () => void;
}

/** Signal-backed lazy component loader: isolates module loading from Suspense and notifies when mounted. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Matches solid-js `lazy<T extends Component<any>>`.
export function lazyRetry<T extends Component<any>>(
  loader: () => Promise<{ default: T }>,
  options?: LazyRetryOptions,
): T & { preload: () => Promise<void> } {
  let loaded: T | undefined;
  let inFlight: Promise<T> | undefined;

  function load() {
    inFlight ??= retryDynamicImport(loader).then(
      (m) => {
        if (documentCssPreloadError !== undefined) throw documentCssPreloadError;
        loaded = m.default;
        return m.default;
      },
      (err) => {
        inFlight = undefined;
        throw err;
      },
    );
    return inFlight;
  }

  const component = ((props: Parameters<T>[0]) => {
    const [comp, setComp] = createSignal<T | undefined>(loaded);
    const [error, setError] = createSignal<unknown>(loaded ? undefined : documentCssPreloadError);
    let alive = true;
    onCleanup(() => { alive = false; });

    if (loaded) {
      options?.onReady?.();
    } else if (documentCssPreloadError === undefined) {
      void load().then(
        (c) => {
          if (!alive) return;
          if (documentCssPreloadError !== undefined) {
            setError(() => documentCssPreloadError);
            return;
          }
          setComp(() => c);
          options?.onReady?.();
        },
        (err) => {
          if (alive) setError(() => err);
        },
      );
    }

    return createMemo(() => {
      const err = error();
      if (err !== undefined) throw err;
      const c = comp();
      return c ? untrack(() => createComponent(c, props)) : undefined;
    }) as unknown as JSX.Element;
  }) as T;
  return Object.assign(component, {
    async preload() {
      // Surface failures through the mounted route's error boundary. A later mount can retry a transient failure.
      if (!loaded && documentCssPreloadError === undefined) await load().catch(() => {});
    },
  });
}

/** Load one module per idle turn without mounting a page, starting its reports or restoring its scroll. */
export function preloadAtIdle(views: readonly { preload(): Promise<void> }[]): void {
  if (typeof requestIdleCallback === 'undefined') return;
  let idle: number | undefined;
  let disposed = false;
  const schedule = (index: number) => {
    const view = views[index];
    if (disposed || !view || documentCssPreloadError !== undefined) return;
    idle = requestIdleCallback(() => {
      idle = undefined;
      void view.preload().then(() => schedule(index + 1));
    });
  };
  onCleanup(() => {
    disposed = true;
    if (idle !== undefined) cancelIdleCallback(idle);
  });
  schedule(0);
}
