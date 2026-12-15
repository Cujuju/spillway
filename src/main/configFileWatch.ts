import { unwatchFile, watchFile, type Stats } from 'node:fs';

/** A config file rewritten by another program is noticed within this; each poll is one stat of that file. */
export const CONFIG_FILE_POLL_MS = 1_000;

/**
 * Calls onChange when `file` is created, changed, replaced or deleted. Returns stop. Polls: a macOS directory
 * fs.watch is a subtree FSEvents stream whose close blocks the main thread for seconds.
 */
export function watchConfigFile(file: string, onChange: () => void): () => void {
  const listener = (curr: Stats, prev: Stats) => {
    if (curr.mtimeMs !== prev.mtimeMs || curr.ino !== prev.ino || curr.size !== prev.size || curr.nlink !== prev.nlink) onChange();
  };
  watchFile(file, { interval: CONFIG_FILE_POLL_MS, persistent: false }, listener);
  return () => unwatchFile(file, listener);
}
