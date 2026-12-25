/** Works drawn as running water. */

import { providerColors } from '@shared/providerColors';
import { drift, INK, label, lerp, type Draw } from './kit';

const PROVIDER = providerColors(INK.foam);
const SIGN_INS = [
  { name: 'Claude', color: PROVIDER.claude }, { name: 'Codex', color: PROVIDER.codex }, { name: 'Antigravity', color: PROVIDER.antigravity },
  { name: 'Grok', color: PROVIDER.xai }, { name: 'Kimi', color: PROVIDER.kimi }, { name: 'Kimi.ai', color: PROVIDER.kimi },
  { name: 'Devin', color: PROVIDER.devin }, { name: 'Muse', color: PROVIDER.meta },
] as const;

/** Below this width eight names no longer fit on one row. */
const NARROW_PX = 760;

/** One fall per sign-in, landing in a shared pool. */
export const falls: Draw = (sheet) => {
  const { ctx, w, h, random } = sheet;
  const pool = h * 0.7;
  const column = w / SIGN_INS.length;
  ctx.globalCompositeOperation = 'lighter';
  // The falls come out of the dark above the wall rather than from its edge.
  const source = (color: string) => {
    const tint = ctx.createLinearGradient(0, 0, 0, pool);
    tint.addColorStop(0, 'transparent');
    tint.addColorStop(0.45, color);
    return tint;
  };
  SIGN_INS.forEach(({ color }, i) => {
    const middle = column * (i + 0.5);
    const half = column * 0.3;
    const strands = Math.round(half * 1.5);
    ctx.strokeStyle = source(color);
    for (let s = 0; s < strands; s++) {
      const across = (random() + random() + random()) / 1.5 - 1;
      const x = middle + across * half;
      const spread = across * half * 0.35;
      ctx.globalAlpha = 0.1 + random() * 0.4 * (1 - Math.abs(across));
      ctx.lineWidth = 0.6 + random() * 1.8;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.bezierCurveTo(x, pool * 0.5, x + spread, pool * 0.8, x + spread, pool + random() * 10);
      ctx.stroke();
    }
    const splash = ctx.createRadialGradient(middle, pool, 0, middle, pool, column * 0.75);
    splash.addColorStop(0, color);
    splash.addColorStop(1, 'transparent');
    ctx.globalAlpha = 0.5;
    ctx.fillStyle = splash;
    ctx.save();
    ctx.translate(0, pool);
    ctx.scale(1, 0.22);
    ctx.translate(0, -pool);
    ctx.fillRect(middle - column, pool - column, column * 2, column * 2);
    ctx.restore();
  });
  // Ripples take the color of the fall above, then lose it to the pool's as they near the viewer.
  const ripples = Math.round(w * 1.1);
  for (let r = 0; r < ripples; r++) {
    const depth = random() ** 1.6;
    const x = random() * w;
    const y = lerp(pool + 4, h, depth);
    const length = lerp(14, 130, depth) * (0.5 + random());
    ctx.strokeStyle = random() < depth * 1.2 ? INK.sky : SIGN_INS[Math.min(SIGN_INS.length - 1, Math.floor(x / column))]!.color;
    ctx.globalAlpha = lerp(0.55, 0.1, depth);
    ctx.lineWidth = lerp(0.7, 2.6, depth);
    ctx.beginPath();
    ctx.moveTo(x - length / 2, y);
    ctx.quadraticCurveTo(x, y + lerp(1, 7, depth), x + length / 2, y);
    ctx.stroke();
  }
  SIGN_INS.forEach(({ name }, i) => label(sheet, name, column * (i + 0.5), h - (w < NARROW_PX && i % 2 ? 40 : 18), 'center'));
};

const BRANCH = { subagent: INK.sky, fork: INK.violet, compaction: INK.gold } as const;
/** In order of leaving the trunk, so every kind the caption names appears at any size. */
const BRANCH_KINDS = [BRANCH.subagent, BRANCH.fork, BRANCH.subagent, BRANCH.compaction, BRANCH.subagent];

/** A conversation running down the wall, with its branches leaving it. */
export const delta: Draw = ({ ctx, w, h, random }) => {
  ctx.globalCompositeOperation = 'lighter';
  ctx.lineCap = 'round';
  const STEP = 5;
  let trunkBranches = 0;
  const flow = (startX: number, startY: number, startAngle: number, width: number, length: number, color: string, depth: number) => {
    let x = startX, y = startY, angle = startAngle;
    const phase = random() * 9;
    const path: [number, number][] = [];
    let side = random() < 0.5 ? -1 : 1;
    let untilBranch = 40 + random() * 50;
    for (let run = 0; run < length && y < h && x > 0 && x < w; run += STEP) {
      // Streams wander, then gravity turns them back down the wall.
      angle += drift(run / 60, phase) * 0.07 + (Math.PI / 2 - angle) * 0.025;
      x += Math.cos(angle) * STEP;
      y += Math.sin(angle) * STEP;
      path.push([x, y]);
      untilBranch -= STEP;
      if (depth < 3 && untilBranch <= 0 && run < length * 0.85) {
        flow(x, y, angle + side * (0.6 + random() * 0.5), width * 0.52, (length - run) * (0.45 + random() * 0.4), depth ? color : BRANCH_KINDS[trunkBranches++ % BRANCH_KINDS.length]!, depth + 1);
        side = -side;
        untilBranch = (depth ? 46 : 34) + random() * 60;
      }
    }
    const strands = Math.max(1, Math.round(width));
    ctx.strokeStyle = color;
    for (let s = 0; s < strands; s++) {
      const offset = strands === 1 ? 0 : (s / (strands - 1) - 0.5) * width;
      const wobble = random() * 9;
      ctx.globalAlpha = 0.28 + random() * 0.5;
      ctx.lineWidth = 0.6 + random() * 0.9;
      ctx.beginPath();
      path.forEach(([px, py], i) => {
        const taper = 1 - (i / path.length) * 0.8;
        ctx.lineTo(px + (offset + drift(i / 9, wobble) * 1.6) * taper, py);
      });
      ctx.stroke();
    }
    const end = path.at(-1);
    if (!end || !depth) return;
    ctx.globalAlpha = 0.95;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(end[0], end[1], 2.4, 0, 7);
    ctx.fill();
  };
  flow(w * 0.5, 0, Math.PI / 2, Math.min(17, w / 28), h * 1.1, INK.foam, 0);
};

const CLIENTS = ['Claude Code', 'Codex', 'Other tools'];
const ACCOUNTS = [{ name: 'Claude', color: PROVIDER.claude }, { name: 'Codex', color: PROVIDER.codex }, { name: 'Gemini', color: PROVIDER.gemini }, { name: 'Grok', color: PROVIDER.xai }];
/** The proxy's default address. */
const ENDPOINT = '127.0.0.1:8317';

/** Every client narrows to one address, then opens out to the accounts. */
export const confluence: Draw = (sheet) => {
  const { ctx, w, h, random } = sheet;
  const top = 34, bottom = h - 34, gate = h * 0.48;
  const THREADS = 420;
  ctx.globalCompositeOperation = 'lighter';
  for (let i = 0; i < THREADS; i++) {
    const from = ((i % CLIENTS.length) + 0.5) / CLIENTS.length * w + (random() + random() - 1) * w * 0.12;
    const account = Math.floor(random() * ACCOUNTS.length);
    const to = ((account + 0.5) / ACCOUNTS.length) * w + (random() + random() - 1) * w * 0.09;
    const through = w / 2 + (random() + random() - 1) * 26;
    const { color } = ACCOUNTS[account]!;
    const tint = ctx.createLinearGradient(0, top, 0, bottom);
    tint.addColorStop(0, INK.sky);
    tint.addColorStop(0.46, INK.foam);
    tint.addColorStop(0.62, color);
    tint.addColorStop(1, color);
    ctx.strokeStyle = tint;
    ctx.globalAlpha = 0.1 + random() * 0.32;
    ctx.lineWidth = 0.5 + random() * 1.2;
    ctx.beginPath();
    ctx.moveTo(from, top);
    ctx.bezierCurveTo(from, h * 0.27, through, h * 0.27, through, gate);
    ctx.bezierCurveTo(through, h * 0.7, to, h * 0.7, to, bottom);
    ctx.stroke();
  }
  CLIENTS.forEach((name, i) => label(sheet, name, ((i + 0.5) / CLIENTS.length) * w, 20, 'center'));
  ACCOUNTS.forEach(({ name }, i) => label(sheet, name, ((i + 0.5) / ACCOUNTS.length) * w, h - 12, 'center'));
  label(sheet, ENDPOINT, w / 2 + 34, gate + 5);
};
