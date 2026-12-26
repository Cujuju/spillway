/** Works drawn from measurements. The figures are samples. */

import { clamp01, drift, FULL_TURN, INK, label, lerp, line, type Draw } from './kit';

/** Quota left in each 5-hour window over a week, one ridge per account. */
export const ridges: Draw = (sheet) => {
  const { ctx, w, h, random } = sheet;
  const ROWS = 26, WINDOWS = 20;
  const NOW = 0.3;
  const top = 40, peak = h * 0.2;
  const nowX = w * NOW;
  for (let row = 0; row < ROWS; row++) {
    const depth = row / (ROWS - 1);
    const base = lerp(top + peak, h - 4, depth);
    // Each account's windows start a little after the last one's, so resets sweep down the wall.
    const phase = row * 0.085 + random() * 0.05;
    const appetite = 0.7 + 0.3 * drift(row / 3, 2);
    const points: [number, number][] = [];
    for (let x = 0; x <= w; x += 2) {
      const at = (x / w) * WINDOWS + phase;
      const window = Math.floor(at);
      const hour = ((window * 5) % 24) / 24;
      // Working hours drain a window; overnight ones barely move.
      const busy = clamp01(0.5 + 0.7 * Math.sin((hour - 0.3) * FULL_TURN)) * appetite;
      const left = 1 - busy * (at - window) - (x < nowX ? (drift(x / 7, row) + 1) * 0.025 : 0);
      points.push([x, base - peak * clamp01(left) * lerp(0.7, 1, depth)]);
    }
    // Erase what stands behind the ridge, so the page shows through.
    ctx.globalCompositeOperation = 'destination-out';
    line(ctx, [[0, base + peak], ...points, [w, base + peak]]);
    ctx.fill();
    ctx.globalCompositeOperation = 'source-over';
    const color = `color-mix(in oklab, ${INK.coral} ${Math.round(depth * 100)}%, ${INK.sky})`;
    const body = ctx.createLinearGradient(0, base - peak, 0, base);
    body.addColorStop(0, color);
    body.addColorStop(1, 'transparent');
    ctx.globalAlpha = 0.3;
    ctx.fillStyle = body;
    ctx.fill();
    ctx.strokeStyle = color;
    for (const [from, to, alpha, width] of [[0, nowX, 1, 1.8], [nowX, w, 0.55, 1.1]] as const) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(from, 0, to - from, h);
      ctx.clip();
      ctx.globalAlpha = alpha * lerp(0.45, 1, depth);
      ctx.lineWidth = width;
      line(ctx, points);
      ctx.stroke();
      ctx.restore();
    }
  }
  ctx.globalAlpha = 0.8;
  ctx.fillStyle = INK.foam;
  ctx.fillRect(nowX, 34, 1, h - 34);
  label(sheet, 'Now', nowX, 22, 'center');
  label(sheet, 'Forecast', w, 22, 'right', INK.mist);
};

const DAYS = 7;
/** Four dots an hour. */
const SLOTS = 96;

/** Requests by quarter hour, one ring per day. */
export const clock: Draw = (sheet) => {
  const { ctx, w, h, random } = sheet;
  const cx = w / 2, cy = h / 2;
  const outer = Math.min(w, h) / 2 - 34;
  const inner = outer * 0.3;
  const spacing = (outer - inner) / (DAYS - 1);
  for (let day = 0; day < DAYS; day++) {
    const radius = inner + day * spacing;
    const weekend = day >= DAYS - 2;
    for (let slot = 0; slot < SLOTS; slot++) {
      const hour = (slot / SLOTS) * 24;
      const morning = Math.exp(-(((hour - 10.5) / 2.2) ** 2));
      const afternoon = Math.exp(-(((hour - 15.5) / 2.6) ** 2));
      const evening = Math.exp(-(((hour - 21.5) / 1.6) ** 2)) * 0.6;
      const use = clamp01((morning + afternoon) * (weekend ? 0.35 : 0.95) + evening + 0.05) * (0.35 + random() * 0.65);
      const angle = (slot / SLOTS) * FULL_TURN - Math.PI / 2;
      const daylight = clamp01(Math.sin(((hour - 6) / 12) * Math.PI) * 2.2);
      ctx.fillStyle = `color-mix(in oklab, ${INK.gold} ${Math.round(daylight * 100)}%, ${INK.blue})`;
      ctx.globalAlpha = 0.3 + use * 0.7;
      ctx.beginPath();
      ctx.arc(cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius, 0.9 + use * Math.min(spacing * 0.42, (FULL_TURN * radius) / SLOTS * 0.95), 0, FULL_TURN);
      ctx.fill();
    }
  }
  label(sheet, 'Midnight', cx, cy - outer - 16, 'center', INK.mist);
  label(sheet, 'Noon', cx, cy + outer + 26, 'center', INK.mist);
};

/** Shares of a sample week's cost, top to bottom. */
const LAYERS = [
  { name: 'Uncached input', share: 0.2, color: '#e8a23d' },
  { name: 'Cache writes', share: 0.11, color: '#2fb7b0' },
  { name: 'Cache reads', share: 0.22, color: '#2f8f7a' },
  { name: 'Output', share: 0.47, color: '#6478f0' },
] as const;

/** Spending as sediment. */
export const strata: Draw = (sheet) => {
  const { ctx, w, h, random } = sheet;
  const top = h * 0.12, height = h - top;
  /** Offset of a boundary at x; deeper layers have settled flatter. */
  const edge = (at: number, x: number) => top + at * height + drift(x / (w * 0.13), 2 + at * 2.4) * h * 0.075 * (1 - at * 0.6);
  let from = 0;
  for (const { name, share, color } of LAYERS) {
    const to = from + share;
    const seams = Math.round(share * height / 4);
    for (let s = 0; s <= seams; s++) {
      const at = lerp(from, to, s / seams);
      const points: [number, number][] = [];
      for (let x = 0; x <= w + 6; x += 6) points.push([x, edge(at, x)]);
      ctx.fillStyle = `color-mix(in oklab, ${color} ${Math.round(96 - (s / seams) * 34 - random() * 16)}%, #061440)`;
      line(ctx, [[0, h], ...points, [w, h]]);
      ctx.fill();
    }
    label(sheet, `${name}, ${Math.round(share * 100)}%`, Math.max(20, w * 0.05), edge((from + to) / 2, w * 0.05) + 5, 'left', '#ffffff');
    from = to;
  }
};

/** Thinking per reply, one point a day, against its normal range. */
export const band: Draw = (sheet) => {
  const { ctx, w, h, random } = sheet;
  const REPORTED_DAYS = w < 700 ? 34 : 72, FELL_ON = 0.8, UPDATE_ON = 0.42;
  const LINES = 90;
  const middle = (x: number) => h * 0.4 + drift(x / (w * 0.17), 1.3) * h * 0.1;
  const half = (x: number) => h * (0.17 + 0.035 * drift(x / (w * 0.1), 4));
  ctx.globalCompositeOperation = 'lighter';
  for (let i = 0; i < LINES; i++) {
    const across = (i / (LINES - 1)) * 2 - 1;
    const phase = random() * 9;
    ctx.strokeStyle = Math.abs(across) < 0.4 ? INK.sky : INK.blue;
    ctx.globalAlpha = 0.16 + (1 - Math.abs(across)) * 0.34 * random() + 0.06;
    ctx.lineWidth = 0.7 + random() * 1.6;
    ctx.beginPath();
    for (let x = -8; x <= w + 8; x += 8) ctx.lineTo(x, middle(x) + across * half(x) + drift(x / 90, phase) * 5);
    ctx.stroke();
  }
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  for (let day = 0; day < REPORTED_DAYS; day++) {
    const x = ((day + 0.5) / REPORTED_DAYS) * w;
    const out = (day / REPORTED_DAYS - FELL_ON) / (1 - FELL_ON);
    const low = out > 0;
    const y = low ? middle(x) + half(x) + h * (0.08 + 0.2 * Math.sqrt(out)) + drift(day, 3) * 12 : middle(x) + (random() + random() - 1) * half(x) * 0.8;
    if (low) {
      ctx.fillStyle = INK.coral;
      ctx.globalAlpha = 0.45;
      ctx.fillRect(x - 0.5, middle(x) + half(x), 1, y - middle(x) - half(x));
      ctx.globalAlpha = 1;
    } else ctx.fillStyle = INK.foam;
    ctx.beginPath();
    ctx.arc(x, y, low ? 6 : 3, 0, FULL_TURN);
    ctx.fill();
  }
  const updateX = w * UPDATE_ON;
  ctx.globalAlpha = 0.8;
  ctx.fillStyle = INK.foam;
  ctx.fillRect(updateX, h * 0.06, 1, h * 0.72);
  label(sheet, 'Client updated', updateX + 10, h * 0.06 + 12);
  label(sheet, 'Below normal', w * FELL_ON - 14, h * 0.86, 'right', INK.coral);
};
