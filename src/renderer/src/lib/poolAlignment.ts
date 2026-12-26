import type { Credential, HistorySample, LimitWindow, WindowSummary } from '@shared/types';
import { lengthLineId } from './poolWindows';

export const hasReading = (w: LimitWindow) => w.key !== '' && w.usedPercent !== null;
export const durationWindow = (windows: LimitWindow[], durationMs: number | null) =>
  windows.find((w) => !w.scoped && w.durationMs === durationMs && hasReading(w));

/** Align forecast inputs by duration when a provider's window keys differ across accounts. */
export function alignPoolWindows(group: Credential[], samples: HistorySample[], summaries: WindowSummary[], scoped: boolean) {
  const originalByAlias = new Map<string, string>();
  const aliasByOriginal = new Map<string, string>();
  let mixed = false;
  const aliases = new Map((scoped ? [] : group).map((c) => {
    const durations = new Set<number>();
    const windows = new Map<string, string>();
    for (const w of c.windows) {
      let name = `window:${w.key}`;
      if (!w.scoped && w.durationMs !== null && hasReading(w) && !durations.has(w.durationMs)) {
        name = lengthLineId(String(w.durationMs));
        durations.add(w.durationMs);
      }
      mixed ||= (originalByAlias.get(name) ?? w.key) !== w.key || (aliasByOriginal.get(w.key) ?? name) !== name;
      originalByAlias.set(name, w.key);
      aliasByOriginal.set(w.key, name);
      windows.set(w.key, name);
    }
    return [c.id, windows] as const;
  }));
  const rename = (id: string, key: string) => mixed && aliases.has(id) ? (aliases.get(id)!.get(key) ?? `window:${key}`) : key;
  const renameValues = (id: string, values: Record<string, number>) =>
    mixed ? Object.fromEntries(Object.entries(values).map(([key, value]) => [rename(id, key), value])) : values;
  if (!mixed) return { mixed, group, samples, summaries, rename, renameValues };
  const readings = (field: HistorySample['used']) =>
    Object.fromEntries(Object.entries(field).map(([id, values]) => [id, renameValues(id, values)]));
  return {
    mixed,
    group: group.map((c) => ({ ...c, windows: c.windows.map((w) => ({ ...w, key: rename(c.id, w.key) })) })),
    samples: samples.map(({ at, used, resets, observed }) => ({
      at, used: readings(used), ...(resets && { resets: readings(resets) }), ...(observed && { observed: readings(observed) }),
    })),
    summaries: summaries.map((s) => ({ ...s, key: rename(s.credentialId, s.key) })),
    rename, renameValues,
  };
}
