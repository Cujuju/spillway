import { expect, it } from 'vitest';
import type { StorePlugin } from '@shared/plugins';
import { storeViews } from './pluginStoreViews';

const plugin = (id: string, tags: string[], state: Partial<StorePlugin> = {}): StorePlugin => ({
  id, name: id, description: '', author: '', version: '1.0.0', repository: '', tags, installed: false, updateAvailable: false, ...state,
});

const PLUGINS = [
  plugin('a', ['Provider', 'Codex'], { installed: true }),
  plugin('b', ['provider', 'Provider ', 'Quota'], { installed: true, updateAvailable: true }),
  plugin('c', ['Provider', 'Codex', 'Lonely']),
  plugin('d', []),
];

it('counts the status views', () => {
  expect(storeViews(PLUGINS).status.map(({ id, count }) => [id, count])).toEqual([['all', 4], ['installed', 2], ['updates', 1]]);
});

it('merges tag spellings, counts each plugin once, and drops one-off tags', () => {
  const { tags } = storeViews(PLUGINS);
  expect(tags.map(({ id, label, count }) => ({ id, label, count }))).toEqual([
    { id: 'tag:provider', label: 'Provider', count: 3 },
    { id: 'tag:codex', label: 'Codex', count: 2 },
  ]);
  const provider = tags.find((view) => view.id === 'tag:provider');
  expect(provider && PLUGINS.filter(provider.includes).map((p) => p.id)).toEqual(['a', 'b', 'c']);
});
