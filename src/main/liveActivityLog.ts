import { appendFile, rename, stat } from 'node:fs/promises';
import { appPaths } from './paths';

/** Past this size the log moves to live-activity.prev.log, so two files bound the space used. */
const LOG_ROTATE_BYTES = 256 * 1024;
let writes = Promise.resolve();

/** Appends one line per registration change or relay delivery; never the push token. */
export function logLiveActivity(event: string, activityId: string, detail?: string): void {
  const line = `${new Date().toISOString()} ${event} ${activityId}${detail ? ` ${detail}` : ''}\n`;
  writes = writes.then(async () => {
    const file = appPaths.liveActivityLogFile;
    const size = await stat(file).then((info) => info.size, () => 0);
    if (size > LOG_ROTATE_BYTES) await rename(file, appPaths.liveActivityPrevLogFile);
    await appendFile(file, line);
  }).catch((error: unknown) => console.error('[live-activity] log write failed:', error));
}
