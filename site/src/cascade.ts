/** The entrance: requests pour into one account's basin; when its limit fills, they spill to the next. Pressing a basin resets it. */

import { clamp01, drift, FULL_TURN, INK, lerp, openSheet, seeded } from './art/kit';

interface Basin { name: string; used: number; draining: boolean; fullFor: number; fillSeconds: number; button: HTMLButtonElement; status: HTMLElement }
interface Box { left: number; right: number; lip: number; floor: number }

/** Start mid-story: the first account is out and the second is taking the flow. */
const ACCOUNTS = [
  { name: 'Personal', used: 1, fillSeconds: 16 },
  { name: 'Work', used: 0.58, fillSeconds: 22 },
  { name: 'Studio', used: 0.18, fillSeconds: 26 },
];
/** How long a full basin waits for its reset. */
const RESET_AFTER_SECONDS = 20;
const DRAIN_SECONDS = 1.6;
/** A hidden tab resumes where it stopped instead of jumping. */
const MAX_FRAME_SECONDS = 0.05;
/** Narrower screens stack the title over the cascade. */
const PORTRAIT_PX = 820;
const WALL = 12;
const FALL_COLORS = [INK.foam, INK.water, INK.water, INK.sky, INK.sky, INK.blue];

function layout(w: number, h: number): Box[] {
  const portrait = w < PORTRAIT_PX;
  const [start, end] = portrait ? [0.97, 0.03] : [0.965, 0.3];
  const [top, bottom] = portrait ? [0.62, 0.755] : [0.27, 0.69];
  const width = ((start - end) * w) / ACCOUNTS.length;
  return ACCOUNTS.map((_, i) => {
    const right = start * w - i * width;
    const lip = lerp(top, bottom, i / (ACCOUNTS.length - 1)) * h;
    return { left: right - width, right, lip, floor: lip + (portrait ? 0.07 : 0.13) * h };
  });
}

export function startCascade(canvas: HTMLCanvasElement, controls: HTMLElement): void {
  const basins: Basin[] = ACCOUNTS.map(({ name, used, fillSeconds }) => {
    const button = document.createElement('button');
    const status = document.createElement('span');
    button.type = 'button';
    button.append(name, status);
    controls.append(button);
    const basin = { name, used, fillSeconds, draining: false, fullFor: 0, button, status };
    button.addEventListener('click', () => { basin.draining = true; if (still.matches) { basin.used = 0; basin.draining = false; paint(0); } });
    return basin;
  });
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  let sheet = openSheet(canvas);
  let boxes: Box[] = [];
  let scenery: HTMLCanvasElement | null = null;
  let time = 0, last = 0, frame = 0, visible = true;

  /** Concrete never changes, so it is drawn once per size. */
  function build(): void {
    sheet = openSheet(canvas);
    if (!sheet) return;
    const { w, h } = sheet;
    boxes = layout(w, h);
    scenery = document.createElement('canvas');
    scenery.width = canvas.width;
    scenery.height = canvas.height;
    const ctx = scenery.getContext('2d')!;
    ctx.scale(canvas.width / w, canvas.height / h);
    const random = seeded();
    const river = h * 0.9;

    const glow = ctx.createRadialGradient(w * 0.78, h * 0.1, 0, w * 0.78, h * 0.1, Math.max(w, h) * 0.7);
    glow.addColorStop(0, 'rgb(42 98 214 / .55)');
    glow.addColorStop(1, 'transparent');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);

    // Two ranks of distant monoliths, paler the farther they stand.
    for (const [count, height, color] of [[9, 0.62, 'rgb(48 84 172 / .28)'], [6, 0.42, 'rgb(28 54 124 / .5)']] as const) {
      ctx.fillStyle = color;
      for (let i = 0; i < count; i++) {
        const x = ((i + random() * 0.6) / count) * w;
        const top = river - (0.25 + 0.75 * (x / w)) * height * h * (0.6 + random() * 0.5);
        ctx.fillRect(x, top, (w / count) * (0.5 + random() * 0.4), river - top);
      }
    }

    boxes.forEach(({ left, right, lip, floor }) => {
      const face = ctx.createLinearGradient(left, 0, right, 0);
      face.addColorStop(0, '#5a6896');
      face.addColorStop(0.08, '#3a4675');
      face.addColorStop(1, '#1e2852');
      ctx.fillStyle = face;
      ctx.beginPath();
      ctx.moveTo(left, lip);
      ctx.lineTo(left + WALL, lip);
      ctx.lineTo(left + WALL, floor);
      ctx.lineTo(right - WALL, floor);
      ctx.lineTo(right - WALL, lip - 14);
      ctx.lineTo(right, lip - 14);
      ctx.lineTo(right, h);
      ctx.lineTo(left, h);
      ctx.fill();
      ctx.save();
      ctx.clip();
      // Board-formed concrete: the grain of the planks it was poured against.
      for (let x = left; x < right; x += 22) {
        ctx.fillStyle = `rgb(${random() < 0.5 ? '255 255 255' : '0 4 30'} / ${0.02 + random() * 0.05})`;
        ctx.fillRect(x, lip - 14, 22, h);
        ctx.fillStyle = 'rgb(0 4 30 / .16)';
        ctx.fillRect(x, lip - 14, 1, h);
      }
      const shade = ctx.createLinearGradient(0, floor, 0, h);
      shade.addColorStop(0, 'transparent');
      shade.addColorStop(1, 'rgb(7 24 74 / .95)');
      ctx.fillStyle = shade;
      ctx.fillRect(left, floor, right - left, h - floor);
      ctx.restore();
      ctx.fillStyle = '#04103a';
      ctx.fillRect(left + WALL, lip, right - left - WALL * 2, floor - lip);
      ctx.fillStyle = 'rgb(214 230 255 / .75)';
      ctx.fillRect(left, lip, WALL, 2);
      ctx.fillRect(right - WALL, lip - 14, WALL, 2);
      ctx.fillStyle = 'rgb(214 230 255 / .22)';
      ctx.fillRect(left + WALL, floor, right - left - WALL * 2, 1.5);
    });

    basins.forEach(({ button }, i) => {
      const { left, right, floor } = boxes[i]!;
      Object.assign(button.style, { left: `${left}px`, width: `${right - left}px`, top: `${floor + 10}px` });
    });
  }

  /** A sheet of falling strands from one point to another. */
  function fall(ctx: CanvasRenderingContext2D, x: number, y: number, toX: number, toY: number, width: number, seed: number, strength: number): void {
    const random = seeded(seed);
    const strands = Math.round(18 + width * 0.9);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    for (let i = 0; i < strands; i++) {
      const across = (random() + random()) - 1;
      const endX = toX + across * width * 0.5;
      const beginX = x === toX ? endX : x;
      const beginY = y + (x === toX ? 0 : across * 3);
      const speed = 260 + random() * 240;
      const dash = 40 + random() * 150, gap = 8 + random() * 46;
      ctx.strokeStyle = FALL_COLORS[Math.floor(random() * FALL_COLORS.length)]!;
      ctx.globalAlpha = (0.16 + random() * 0.4) * strength;
      ctx.lineWidth = 0.8 + random() * 2.6;
      ctx.setLineDash([dash, gap]);
      ctx.lineDashOffset = -time * speed - random() * 400;
      ctx.beginPath();
      ctx.moveTo(beginX, beginY);
      ctx.quadraticCurveTo(endX, beginY, endX, lerp(beginY, toY, 0.35));
      ctx.lineTo(endX, toY);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.translate(toX, toY);
    ctx.scale(1, 0.32);
    const mist = ctx.createRadialGradient(0, 0, 0, 0, 0, width * 1.5);
    mist.addColorStop(0, `rgb(214 246 255 / ${0.6 * strength})`);
    mist.addColorStop(1, 'transparent');
    ctx.globalAlpha = 1;
    ctx.fillStyle = mist;
    ctx.fillRect(-width * 1.5, -width * 1.5, width * 3, width * 3);
    ctx.restore();
  }

  const surface = (x: number) => drift(x / 34 + time * 1.9, time * 0.8) * 1.8;

  function paint(elapsed: number): void {
    if (!sheet || !scenery) return;
    const { ctx, w, h } = sheet;
    time += elapsed;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(scenery, 0, 0, w, h);

    // Requests reach the first basin with room by way of every full one before it.
    let flowing = true;
    const spills: boolean[] = [];
    for (const basin of basins) {
      const full = basin.used >= 1 && !basin.draining;
      if (basin.draining) {
        basin.used -= elapsed / DRAIN_SECONDS;
        if (basin.used <= 0) Object.assign(basin, { used: 0, draining: false, fullFor: 0 });
      } else if (full) {
        basin.fullFor += elapsed;
        if (basin.fullFor > RESET_AFTER_SECONDS) basin.draining = true;
      } else if (flowing) basin.used = Math.min(1, basin.used + elapsed / basin.fillSeconds);
      spills.push(flowing && full);
      flowing &&= full;
    }

    const river = h * 0.9;
    const stream = Math.min(74, w * 0.075);
    boxes.forEach(({ left, right, lip, floor }, i) => {
      const { used, status, draining } = basins[i]!;
      const inner = { left: left + WALL, right: right - WALL };
      const level = lerp(floor, lip, clamp01(used));
      if (used > 0.005) {
        const water = ctx.createLinearGradient(0, level, 0, floor);
        water.addColorStop(0, 'rgb(93 244 254 / .95)');
        water.addColorStop(0.12, 'rgb(25 169 255 / .92)');
        water.addColorStop(1, 'rgb(10 62 190 / .92)');
        ctx.fillStyle = water;
        ctx.beginPath();
        ctx.moveTo(inner.left, floor);
        for (let x = inner.left; x <= inner.right; x += 6) ctx.lineTo(x, Math.min(floor, level + surface(x)));
        ctx.lineTo(inner.right, level + surface(inner.right));
        ctx.lineTo(inner.right, floor);
        ctx.fill();
        const random = seeded(i + 1);
        ctx.fillStyle = '#d6f6ff';
        for (let c = 0; c < 26; c++) {
          const y = lerp(level + 6, floor, random());
          const x = inner.left + ((random() * (inner.right - inner.left) + time * (8 + random() * 14)) % (inner.right - inner.left));
          ctx.globalAlpha = y > floor - 3 ? 0 : 0.1 + random() * 0.2;
          ctx.fillRect(x, y, Math.min(12 + random() * 34, inner.right - x), 1.4);
        }
        ctx.globalAlpha = 1;
      }
      const reached = i === 0 || spills[i - 1];
      if (reached) {
        const source = i === 0 ? null : boxes[i - 1]!;
        const target = source ? source.left - stream * 0.75 : lerp(left, right, 0.62);
        // On narrow screens the stream enters from the side, clear of the title.
        const [fromX, fromY] = source ? [source.left + WALL, source.lip] : w < PORTRAIT_PX ? [w + WALL, lip - h * 0.075] : [target, -20];
        fall(ctx, fromX, fromY, target, level, stream * (source ? 0.8 : 1), i + 11, 1);
      }
      if (spills[i]) {
        ctx.fillStyle = 'rgb(160 246 255 / .9)';
        ctx.fillRect(left, lip - 2.5, WALL + 2, 4);
      }
      const text = draining ? 'Resetting' : used >= 1 ? 'Limit reached' : `${Math.round(used * 100)}% used`;
      if (status.textContent !== text) status.textContent = text;
    });
    if (spills.at(-1)) {
      const { left, lip } = boxes.at(-1)!;
      fall(ctx, left + WALL, lip, left - stream * 0.4, river + 6, stream * 0.7, 31, 0.9);
    }

    // The river carries the page's own color away under the first room.
    const depth = ctx.createLinearGradient(0, river, 0, h);
    depth.addColorStop(0, 'rgb(20 92 214 / .85)');
    depth.addColorStop(1, '#071d57');
    ctx.fillStyle = depth;
    ctx.fillRect(0, river, w, h - river);
    const random = seeded(77);
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < 150; i++) {
      const near = random();
      const length = lerp(20, 170, near) * (0.4 + random());
      const x = ((random() * (w + 200) - time * lerp(8, 34, near)) % (w + 200) + w + 200) % (w + 200) - 100;
      ctx.globalAlpha = lerp(0.42, 0.05, near) * (0.7 + 0.3 * Math.sin(time * 1.4 + random() * FULL_TURN));
      ctx.fillStyle = random() < 0.4 ? INK.water : INK.sky;
      ctx.fillRect(x - length / 2, lerp(river + 2, h, near), length, lerp(1, 2.6, near));
    }
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
  }

  function tick(now: number): void {
    frame = 0;
    paint(Math.min(MAX_FRAME_SECONDS, (now - last) / 1000));
    last = now;
    schedule();
  }
  function schedule(): void {
    if (!frame && visible && !still.matches) frame = requestAnimationFrame(tick);
  }

  new ResizeObserver(() => { build(); paint(0); }).observe(canvas);
  new IntersectionObserver(([entry]) => { visible = entry!.isIntersecting; last = performance.now(); schedule(); }).observe(canvas);
  still.addEventListener('change', schedule);
}
