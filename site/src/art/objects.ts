/** Works drawn from things in the app: its gauges, its storage and its themes. */

import { THEMES } from '@shared/themes';
import { drift, FULL_TURN, INK, label, lerp, type Draw } from './kit';

/** The Watch gauge's sweep, open at the bottom (mobile/ios/SpillwayWatch/QuotaGauge.swift). */
const SWEEP = FULL_TURN * 0.75;
const START = FULL_TURN * 0.375;

/** Three gauges sized like the devices that show them, each sending out ripples. */
export const gauges: Draw = (sheet) => {
  const { ctx, w, h } = sheet;
  const unit = Math.min(w, h * 0.85);
  const DEVICES = [
    { name: 'Desktop', x: 0.42, y: 0.32, r: 0.26, color: INK.coral, week: 0.76, session: 0.64 },
    { name: 'iPhone', x: 0.74, y: 0.66, r: 0.155, color: INK.sky, week: 0.72, session: 0.9 },
    { name: 'Watch', x: 0.24, y: 0.78, r: 0.09, color: INK.violet, week: 0.88, session: 0.42 },
  ];
  ctx.lineCap = 'round';
  ctx.globalCompositeOperation = 'lighter';
  for (const { x, y, r, color } of DEVICES) {
    const radius = r * unit;
    const RIPPLES = 16;
    for (let i = 1; i <= RIPPLES; i++) {
      ctx.strokeStyle = color;
      ctx.globalAlpha = 0.34 * (1 - i / (RIPPLES + 1)) ** 1.6;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(x * w, y * h, radius * 1.12 + (i * unit * 0.022) * (1 + i * 0.05), 0, FULL_TURN);
      ctx.stroke();
    }
  }
  ctx.globalCompositeOperation = 'source-over';
  for (const { name, x, y, r, color, week, session } of DEVICES) {
    const radius = r * unit, ring = radius * 0.17;
    const arc = (at: number, fraction: number, alpha: number) => {
      ctx.strokeStyle = color;
      ctx.globalAlpha = alpha;
      ctx.lineWidth = ring;
      ctx.beginPath();
      ctx.arc(x * w, y * h, at, START, START + SWEEP * fraction);
      ctx.stroke();
    };
    for (const [at, fraction] of [[radius - ring / 2, week], [radius - ring * 1.85, session]] as const) {
      arc(at, 1, 0.18);
      arc(at, fraction, 1);
    }
    label(sheet, name, x * w, y * h + radius + 14, 'center');
  }
};

/** Lines of words that scatter as they cross the page. */
export const cipher: Draw = ({ ctx, w, h, random }) => {
  const LEADING = 17, GRAIN = 3;
  for (let y = 10, row = 0; y < h - 4; y += LEADING, row++) {
    const paragraphEnd = row % 7 === 6;
    if (row % 7 === 5) continue;
    const end = paragraphEnd ? w * (0.35 + random() * 0.4) : w;
    let x = 0;
    while (x < end) {
      const word = 14 + random() * 62;
      for (let g = 0; g < word; g += GRAIN) {
        const at = (x + g) / w;
        const scatter = Math.max(0, (at - 0.4 + drift(y / 70, 2) * 0.1) / 0.45) ** 1.5;
        ctx.globalAlpha = scatter > 0.02 ? 0.35 + random() * 0.6 : 0.9;
        ctx.fillStyle = scatter > 0.12 ? (random() < 0.5 ? INK.water : INK.blue) : INK.foam;
        const reach = Math.min(1, scatter);
        ctx.fillRect(x + g + (random() - 0.5) * reach * 26, y + (random() - 0.5) * reach * LEADING * 2.1, GRAIN + (reach ? 0 : 0.6), lerp(5, GRAIN, reach));
      }
      x += word + 9;
    }
  }
};

/** Fewest panels a row can hold, and the width each needs for its name. */
const MIN_COLUMNS = 4, PANEL_PX = 90;

/** Narrower panels stack a name's words. */
const SHORT_LABEL_PX = 135;

/** Each theme's palette as a color field. */
export const pigments: Draw = (sheet) => {
  const { ctx, w, h, random } = sheet;
  const fits = Math.max(MIN_COLUMNS, Math.floor(w / PANEL_PX));
  const columns = Math.ceil(THEMES.length / Math.ceil(THEMES.length / fits));
  const rows = Math.ceil(THEMES.length / columns);
  const margin = Math.max(20, w * 0.05), gap = Math.max(8, w * 0.012), caption = 46;
  const width = (w - margin * 2 - gap * (columns - 1)) / columns;
  const height = h / rows - caption;
  THEMES.forEach(({ label: name, palette }, i) => {
    const x = margin + (i % columns) * (width + gap);
    const y = Math.floor(i / columns) * (height + caption);
    ctx.globalAlpha = 1;
    ctx.fillStyle = palette.surface;
    ctx.fillRect(x, y, width, height);
    let at = 0.04;
    for (const [color, share] of [[palette.accent, 0.42], [palette.green, 0.12], [palette.amber, 0.2], [palette.red, 0.1]] as const) {
      // Soft, uneven edges: many thin passes, each a little off the last.
      for (let pass = 0; pass < 26; pass++) {
        const inset = width * 0.07 + random() * width * 0.05;
        ctx.globalAlpha = 0.12;
        ctx.fillStyle = color;
        ctx.fillRect(x + inset, y + at * height + random() * height * 0.014, width - inset * 2, share * height - random() * height * 0.018);
      }
      at += share + 0.025;
    }
    const words = name.split(' ');
    const lines = width < SHORT_LABEL_PX ? words : [name];
    lines.forEach((text, l) => label(sheet, text, x, y + height + 20 + l * 17));
  });
};
