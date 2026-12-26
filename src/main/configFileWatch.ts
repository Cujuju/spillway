import { unwatchFile, watchFile, type Stats } from 'node:fs';

/** A config file rewritten by another program is noticed within this; each poll is one stat of that file. */
export const CONFIG_FILE_POLL_MS = 1_000;

/**
 * Calls onChange when `file` is created, changed, replaced or deleted. Returns stop. Polls: a macOS directory
 * fs.watch is a subtree FSEvents stream whose close blocks the main thread for seconds.
 */
export function watchConfigFile(file: string, onChange: () => void, interval = CONFIG_FILE_POLL_MS): () => void {
  // libuv reports only real stat changes, plus one first call for a missing file (both stats zeroed, nlink 0).
  const listener = (curr: Stats, prev: Stats) => { if (curr.nlink || prev.nlink) onChange(); };
  watchFile(file, { interval, persistent: false }, listener);
  return () => unwatchFile(file, listener);
}
