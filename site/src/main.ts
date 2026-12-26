/** Hangs the artwork and wires the page; the words are already in the HTML. */

import { ART, type ArtName } from './art';
import { openSheet } from './art/kit';
import { startCascade } from './cascade';

const all = <T extends HTMLElement>(selector: string) => [...document.querySelectorAll<T>(selector)];
const one = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

startCascade(one<HTMLCanvasElement>('#cascade'), one('.basins'));

/** Canvas text needs its typeface loaded before the first stroke. */
await Promise.allSettled([document.fonts.load("15px 'Hanken Grotesk'")]);
const hung = new Map<Element, string>();
const hanging = new ResizeObserver((entries) => {
  for (const { target } of entries) {
    const canvas = target as HTMLCanvasElement;
    const size = `${canvas.clientWidth}x${canvas.clientHeight}`;
    if (hung.get(canvas) === size) continue;
    hung.set(canvas, size);
    const sheet = openSheet(canvas);
    if (sheet) ART[canvas.dataset.art as ArtName](sheet);
  }
});
for (const canvas of all('canvas[data-art]')) hanging.observe(canvas);

/** The middle of the screen decides which room you are in. */
const links = new Map(all<HTMLAnchorElement>('nav a').map((a) => [a.hash.slice(1), a]));
const list = one('nav div');
const rooms = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    const link = links.get(target.id);
    if (!link) continue;
    if (!isIntersecting) { link.removeAttribute('aria-current'); continue; }
    link.setAttribute('aria-current', 'true');
    list.scrollTo({ left: link.offsetLeft - list.clientWidth / 2 + link.clientWidth / 2 });
  }
}, { rootMargin: '-50% 0px -50% 0px' });
for (const section of all('main > section')) rooms.observe(section);

const viewer = one<HTMLDialogElement>('#viewer');
const enlarged = viewer.querySelector('img')!;
for (const button of all('.plate button')) {
  button.addEventListener('click', () => {
    const { src, alt } = button.querySelector('img')!;
    enlarged.src = src;
    enlarged.alt = alt;
    viewer.classList.toggle('phone', button.closest('.phone') !== null);
    viewer.showModal();
  });
}
viewer.addEventListener('click', ({ target }) => { if (target !== enlarged) viewer.close(); });
