import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const dir = vi.hoisted(() => ({ root: '' }));
vi.mock('./paths', () => ({
  appPaths: {
    get liveActivityLogFile() { return `${dir.root}/live-activity.log`; },
    get liveActivityPrevLogFile() { return `${dir.root}/live-activity.prev.log`; },
  },
}));
const { logLiveActivity } = await import('./liveActivityLog');
const rotateBytes = 256 * 1024;

afterEach(() => rmSync(dir.root, { recursive: true, force: true }));

it('appends one line per event and moves a full log aside', async () => {
  dir.root = mkdtempSync(path.join(tmpdir(), 'live-activity-log-'));
  const file = path.join(dir.root, 'live-activity.log');
  writeFileSync(file, 'x'.repeat(rotateBytes + 1));
  logLiveActivity('delivered', 'activity-id', '204');
  logLiveActivity('removed', 'activity-id', 'expired');
  await vi.waitFor(() => expect(readFileSync(file, 'utf8').split('\n').filter(Boolean)).toHaveLength(2));
  expect(readFileSync(file, 'utf8')).toMatch(/^\S+ delivered activity-id 204\n\S+ removed activity-id expired\n$/);
  expect(statSync(path.join(dir.root, 'live-activity.prev.log')).size).toBe(rotateBytes + 1);
});
