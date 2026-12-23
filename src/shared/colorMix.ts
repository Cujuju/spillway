/** CSS `color-mix` for opaque hex colours, for surfaces without a CSS engine (Apple Watch). */

type Triple = readonly [number, number, number];

const CHANNEL_MAX = 255;
const TURN = 360;
/** Below this OKLCH chroma a colour is grey and has no hue of its own. */
const GREY_CHROMA = 1e-4;

const channels = (hex: string): Triple => {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & CHANNEL_MAX, (value >> 8) & CHANNEL_MAX, value & CHANNEL_MAX];
};
const toHex = (rgb: Triple): string =>
  `#${rgb.map((c) => Math.round(Math.min(CHANNEL_MAX, Math.max(0, c))).toString(16).padStart(2, '0')).join('')}`;
const blend = (from: number, to: number, toShare: number) => from + (to - from) * toShare;

// sRGB transfer function (IEC 61966-2-1) and Björn Ottosson's OKLab matrices.
const linear = (c: number) => { const v = c / CHANNEL_MAX; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const encoded = (v: number) => CHANNEL_MAX * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

function oklch(hex: string): { l: number; c: number; h: number } {
  const [r, g, b] = channels(hex).map(linear) as unknown as Triple;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const x = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const y = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, c: Math.hypot(x, y), h: Math.atan2(y, x) * TURN / (2 * Math.PI) };
}

function fromOklch(lightness: number, chroma: number, hue: number): string {
  const angle = hue * 2 * Math.PI / TURN;
  const x = chroma * Math.cos(angle);
  const y = chroma * Math.sin(angle);
  const l = (lightness + 0.3963377774 * x + 0.2158037573 * y) ** 3;
  const m = (lightness - 0.1055613458 * x - 0.0638541728 * y) ** 3;
  const s = (lightness - 0.0894841775 * x - 1.291485548 * y) ** 3;
  return toHex([
    encoded(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    encoded(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    encoded(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ]);
}

/** `color-mix(in oklch, to toShare%, from)`: the hue takes the shorter arc. `toShare` is 0–1. */
export function mixOklch(from: string, to: string, toShare: number): string {
  const a = oklch(from);
  const b = oklch(to);
  const start = a.c < GREY_CHROMA ? b.h : a.h;
  const end = b.c < GREY_CHROMA ? start : b.h;
  const arc = ((end - start + TURN * 1.5) % TURN) - TURN / 2;
  return fromOklch(blend(a.l, b.l, toShare), blend(a.c, b.c, toShare), start + arc * toShare);
}

/** `color-mix(in srgb, to toShare%, from)`. `toShare` is 0–1. */
export function mixSrgb(from: string, to: string, toShare: number): string {
  const a = channels(from);
  const b = channels(to);
  return toHex([blend(a[0], b[0], toShare), blend(a[1], b[1], toShare), blend(a[2], b[2], toShare)]);
}
