/** What every artwork shares: a sized canvas, seeded randomness and the water's colors. */

export interface Sheet { ctx: CanvasRenderingContext2D; w: number; h: number; random: () => number }
export type Draw = (sheet: Sheet) => void;

export const INK = { foam: '#eaf4ff', mist: '#a9badf', water: '#5df4fe', sky: '#19a9ff', blue: '#2f6bff', violet: '#9a7bff', gold: '#f2c46d', coral: '#ff8a5c' } as const;
export const FULL_TURN = Math.PI * 2;

/** Sharper than this costs fill time without showing. */
const MAX_PIXEL_RATIO = 2;
const SEED = 1931;

/** Mulberry32: the same picture on every visit. */
export function seeded(seed = SEED): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Matches the canvas's pixels to its laid-out size; null while it has none. */
export function openSheet(canvas: HTMLCanvasElement): Sheet | null {
  const { clientWidth: w, clientHeight: h } = canvas;
  const ctx = canvas.getContext('2d');
  if (!ctx || !w || !h) return null;
  const ratio = Math.min(devicePixelRatio, MAX_PIXEL_RATIO);
  canvas.width = Math.round(w * ratio);
  canvas.height = Math.round(h * ratio);
  ctx.scale(ratio, ratio);
  return { ctx, w, h, random: seeded() };
}

export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** Smooth, wandering value in about -1..1. */
export const drift = (x: number, phase: number) => (Math.sin(x + phase) + Math.sin(x * 2.3 + phase * 1.7) * 0.5 + Math.sin(x * 4.1 + phase * 0.6) * 0.25) / 1.75;

export function label({ ctx }: Sheet, text: string, x: number, y: number, align: CanvasTextAlign = 'left', color: string = INK.foam): void {
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.font = "15px 'Hanken Grotesk', system-ui, sans-serif";
  ctx.textAlign = align;
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
  ctx.restore();
}

export function line(ctx: CanvasRenderingContext2D, points: readonly (readonly [number, number])[]): void {
  ctx.beginPath();
  points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
}
