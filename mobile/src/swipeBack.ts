import { createEffect, createSignal, onCleanup, onMount } from 'solid-js';

const EDGE_WIDTH = 28;
const DIRECTION_SLOP = 8;
const FLICK_DISTANCE = 50;
const FLICK_SPEED = 0.5;
const COMMIT_RATIO = 0.35;
const SETTLE_MS = 220;
const CLICK_SUPPRESS_MS = 400;
const SAMPLE_WINDOW_MS = 100;

interface Gesture {
  id: number;
  x: number;
  y: number;
  width: number;
  claimed: boolean;
  distance: number;
  samples: { distance: number; time: number }[];
}

/** iOS left-edge swipe-right back navigation for Settings subpages. */
export function useSwipeBack(options: {
  mount: () => HTMLElement | undefined;
  canGoBack: () => boolean;
  onBack: () => void;
}) {
  const [swiping, setSwiping] = createSignal(false);
  let gesture: Gesture | undefined;
  let settling = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let clickTimer: ReturnType<typeof setTimeout> | undefined;
  let suppressClick = false;

  const reset = () => {
    clearTimeout(timer);
    timer = undefined;
    gesture = undefined;
    settling = false;
    setSwiping(false);
    const element = options.mount();
    if (!element) return;
    element.classList.remove('swipe-back', 'swipe-back-settling');
    element.style.removeProperty('--swipe-back-offset');
    element.style.removeProperty('--swipe-back-width');
  };

  const preventClick = () => {
    suppressClick = true;
    clearTimeout(clickTimer);
    clickTimer = setTimeout(() => { suppressClick = false; }, CLICK_SUPPRESS_MS);
  };

  const abort = () => {
    if (gesture?.claimed) preventClick();
    reset();
  };

  const settle = (commit: boolean) => {
    const current = gesture;
    if (!current) return;
    if (!current.claimed) { reset(); return; }
    preventClick();
    settling = true;
    const finish = () => {
      if (gesture !== current) return;
      const shouldPop = commit && options.canGoBack();
      reset();
      if (shouldPop) options.onBack();
    };
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      finish();
      return;
    }
    const element = options.mount();
    if (!element) { finish(); return; }
    element.classList.add('swipe-back-settling');
    element.getBoundingClientRect();
    element.style.setProperty('--swipe-back-offset', `${commit ? current.width : 0}px`);
    timer = setTimeout(finish, SETTLE_MS + 40);
  };

  const excluded = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return true;
    if (target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="slider"], [data-no-swipe-back]')) return true;
    const root = options.mount();
    for (let node: Element | null = target; node && node !== root; node = node.parentElement) {
      if (node.scrollWidth > node.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(node).overflowX)) return true;
    }
    return false;
  };

  const start = (event: TouchEvent) => {
    if (event.touches.length !== 1) { if (gesture) abort(); return; }
    if (settling) return;
    suppressClick = false;
    clearTimeout(clickTimer);
    if (event.defaultPrevented || !options.canGoBack() || excluded(event.target)) return;
    const element = options.mount();
    if (!element) return;
    const touch = event.touches[0]!;
    const bounds = element.getBoundingClientRect();
    if (touch.clientX < bounds.left || touch.clientX > bounds.left + EDGE_WIDTH || bounds.width <= 0) return;
    gesture = {
      id: touch.identifier, x: touch.clientX, y: touch.clientY, width: bounds.width,
      claimed: false, distance: 0, samples: [{ distance: 0, time: performance.now() }],
    };
  };

  const move = (event: TouchEvent) => {
    const current = gesture;
    if (!current || settling) return;
    if (event.touches.length !== 1 || !options.canGoBack() || !event.cancelable) { abort(); return; }
    const touch = event.touches[0]!;
    if (touch.identifier !== current.id) { abort(); return; }
    const dx = touch.clientX - current.x;
    const dy = Math.abs(touch.clientY - current.y);
    if (!current.claimed) {
      if (document.querySelector('.reorder-armed, .reorder-active')) { reset(); return; }
      if (dx < -DIRECTION_SLOP || (dy >= DIRECTION_SLOP && dy >= Math.abs(dx))) { reset(); return; }
      if (dx < DIRECTION_SLOP || dx < dy * 1.25) return;
      current.claimed = true;
      const element = options.mount();
      if (element) {
        element.style.setProperty('--swipe-back-width', `${current.width}px`);
        element.classList.add('swipe-back');
      }
      setSwiping(true);
    }
    if (event.cancelable) event.preventDefault();
    current.distance = Math.max(0, Math.min(current.width, dx));
    const now = performance.now();
    current.samples = current.samples.filter((sample) => now - sample.time < SAMPLE_WINDOW_MS);
    current.samples.push({ distance: current.distance, time: now });
    options.mount()?.style.setProperty('--swipe-back-offset', `${current.distance}px`);
  };

  const end = (event: TouchEvent) => {
    const current = gesture;
    if (!current || settling) return;
    if (event.type === 'touchcancel' || event.touches.length || !options.canGoBack()) { settle(false); return; }
    const touch = [...event.changedTouches].find((point) => point.identifier === current.id);
    if (!touch) { settle(false); return; }
    current.distance = Math.max(0, Math.min(current.width, touch.clientX - current.x));
    const now = performance.now();
    const sample = current.samples.find((point) => now - point.time <= SAMPLE_WINDOW_MS);
    const speed = sample ? (current.distance - sample.distance) / Math.max(1, now - sample.time) : 0;
    settle(current.distance >= current.width * COMMIT_RATIO || (current.distance >= FLICK_DISTANCE && speed >= FLICK_SPEED));
  };

  const click = (event: MouseEvent) => {
    if (!suppressClick || event.detail === 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    suppressClick = false;
  };

  createEffect(() => {
    if (!options.canGoBack() && gesture) abort();
  });

  onMount(() => {
    const element = options.mount();
    if (!element) return;
    element.addEventListener('touchstart', start, { passive: true });
    element.addEventListener('touchmove', move, { passive: false });
    element.addEventListener('touchend', end);
    element.addEventListener('touchcancel', end);
    element.addEventListener('click', click, true);
    const blur = () => { if (gesture) abort(); };
    window.addEventListener('blur', blur);
    document.addEventListener('visibilitychange', blur);
    onCleanup(() => {
      element.removeEventListener('touchstart', start);
      element.removeEventListener('touchmove', move);
      element.removeEventListener('touchend', end);
      element.removeEventListener('touchcancel', end);
      element.removeEventListener('click', click, true);
      window.removeEventListener('blur', blur);
      document.removeEventListener('visibilitychange', blur);
      clearTimeout(clickTimer);
      reset();
    });
  });

  return { swiping };
}
