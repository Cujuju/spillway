import { expect, it } from 'vitest';
import { connectsAnew } from './remoteInstances';

const saved = { url: 'http://100.64.0.2:47331', linked: true };
const draft = { id: 'b', label: 'B', url: 'http://100.64.0.2:47331/', token: '' };

it.each([
  ['a new instance', draft, undefined, true],
  ['a rename', draft, saved, false],
  ['a corrected token', { ...draft, token: 'right' }, { ...saved, linked: false }, true],
  ['a replaced token', { ...draft, token: 'right' }, saved, true],
  ['a new address', { ...draft, url: 'http://100.64.0.3:47331', token: 'right' }, saved, true],
  ['a rename before it was linked', draft, { ...saved, linked: false }, true],
])('tells whether saving %s makes a new link', (_name, next, before, expected) => {
  expect(connectsAnew(next, before)).toBe(expected);
});
