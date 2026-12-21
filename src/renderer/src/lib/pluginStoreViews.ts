import type { StorePlugin } from '@shared/plugins';

/** A tag gets a sidebar entry once it groups more than one plugin; one-off tags stay reachable through search. */
export const MIN_TAG_PLUGINS = 2;

export interface StoreView {
  id: string;
  label: string;
  count: number;
  includes: (plugin: StorePlugin) => boolean;
}

/** Store tags are free-form: "Interceptor" and "interceptor" are one group. */
const tagKey = (tag: string) => tag.trim().toLowerCase();

const ALL_VIEW: Omit<StoreView, 'count'> = { id: 'all', label: 'All', includes: () => true };
const OTHER_STATUS_VIEWS: Omit<StoreView, 'count'>[] = [
  { id: 'installed', label: 'Installed', includes: (p) => p.installed },
  { id: 'updates', label: 'Updates', includes: (p) => p.updateAvailable },
];

/** The spelling most plugins use; ties keep the first seen. */
function commonest(spellings: Map<string, number>): string {
  let best = '';
  let bestCount = 0;
  for (const [spelling, count] of spellings) {
    if (count > bestCount) [best, bestCount] = [spelling, count];
  }
  return best;
}

/** Sidebar views: All and the other status views, then shared tags by plugin count. */
export function storeViews(plugins: StorePlugin[]): { all: StoreView; status: StoreView[]; tags: StoreView[] } {
  const counted = (view: Omit<StoreView, 'count'>) => ({ ...view, count: plugins.filter(view.includes).length });
  const all = counted(ALL_VIEW);
  const status = [all, ...OTHER_STATUS_VIEWS.map(counted)];
  const groups = new Map<string, { count: number; spellings: Map<string, number> }>();
  for (const plugin of plugins) {
    const counted = new Set<string>();
    for (const tag of plugin.tags) {
      const key = tagKey(tag);
      if (!key) continue;
      const group = groups.get(key) ?? { count: 0, spellings: new Map<string, number>() };
      groups.set(key, group);
      group.spellings.set(tag.trim(), (group.spellings.get(tag.trim()) ?? 0) + 1);
      if (!counted.has(key)) {
        counted.add(key);
        group.count++;
      }
    }
  }
  const tags = [...groups]
    .filter(([, group]) => group.count >= MIN_TAG_PLUGINS)
    .map(([key, group]): StoreView => ({
      id: `tag:${key}`,
      label: commonest(group.spellings),
      count: group.count,
      includes: (p) => p.tags.some((tag) => tagKey(tag) === key),
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  return { all, status, tags };
}
