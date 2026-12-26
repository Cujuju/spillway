/** Turns content.ts into HTML at build time, so the page reads without JavaScript. */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from 'vite';
import { DOWNLOAD_URL, type Feature, PLATFORMS, REPO_URL, type Room, ROOMS, STEPS } from './src/content.ts';
import { PHONE_PLATE } from './src/plates.ts';

const PLATE_DIR = join(import.meta.dirname, 'public/plates');
const DESKTOP_SIZE = { width: 1440, height: 900 };
const PHONE_SIZE = { width: 402, height: 780 };

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const esc = (text: string) => text.replace(/[&<>"]/g, (c) => ENTITIES[c]!);

const terms = (features: Feature[]) => features.map((f) => `<div><dt>${esc(f.name)}</dt><dd>${esc(f.text)}</dd></div>`).join('');

function plate({ name, caption }: Room['plates'][number]): string {
  const file = `${name}.webp`;
  if (!existsSync(join(PLATE_DIR, file))) throw new Error(`site/public/plates/${file} is missing. Run pnpm site:plates.`);
  const phone = name === PHONE_PLATE;
  const { width, height } = phone ? PHONE_SIZE : DESKTOP_SIZE;
  const alt = esc(caption);
  return `<figure class="plate${phone ? ' phone' : ''}">
    <button type="button" aria-label="Enlarge ${alt}"><img src="./plates/${file}" alt="${alt}" width="${width}" height="${height}" loading="lazy" decoding="async"></button>
    <figcaption>${alt}</figcaption>
  </figure>`;
}

function room(r: Room): string {
  const many = r.plates.length > 1;
  const plates = r.plates.length ? `<div class="plates${many ? ' many' : ''}"${many ? ` tabindex="0" role="group" aria-label="${esc(r.nav)} screenshots"` : ''}>${r.plates.map(plate).join('')}</div>` : '';
  return `<section class="room ${r.hang}" id="${r.id}" aria-labelledby="${r.id}-title">
    <header><h2 id="${r.id}-title">${esc(r.title)}</h2><p>${esc(r.lede)}</p></header>
    <figure class="work">
      <canvas data-art="${r.art.name}" role="img" aria-label="${esc(`${r.art.title}. ${r.art.text}`)}"></canvas>
      <figcaption><cite>${esc(r.art.title)}</cite> ${esc(r.art.text)}</figcaption>
    </figure>
    <dl>${terms(r.features)}</dl>
    ${plates}
  </section>`;
}

const SLOTS: Record<string, string> = {
  nav: ROOMS.map((r) => `<a href="#${r.id}">${esc(r.nav)}</a>`).join(''),
  rooms: ROOMS.map(room).join('\n'),
  steps: STEPS.map((s) => `<li><h3>${esc(s.name)}</h3><p>${esc(s.text)}</p></li>`).join(''),
  platforms: terms(PLATFORMS),
  download: DOWNLOAD_URL,
  repo: REPO_URL,
};

export function renderContent(): Plugin {
  return {
    name: 'spillway-site-content',
    transformIndexHtml: {
      order: 'pre',
      handler: (html) => html.replace(/\{\{(\w+)\}\}/g, (_, slot: string) => {
        const value = SLOTS[slot];
        if (value === undefined) throw new Error(`index.html uses the unknown slot ${slot}`);
        return value;
      }),
    },
  };
}
