import { expect, it } from 'vitest';
import { moveById } from './moveById';

it.each([
  ['moves up', 'c', -1, 'acb'],
  ['moves down', 'a', 1, 'bac'],
  ['stays put at the top', 'a', -1, 'abc'],
  ['stays put at the bottom', 'c', 1, 'abc'],
  ['ignores an item already removed', 'x', 1, 'abc'],
])('%s', (_, id, delta, order) => {
  const items = ['a', 'b', 'c'].map((name) => ({ id: name }));
  moveById(items, id, delta);
  expect(items.map((item) => item.id).join('')).toBe(order);
});
