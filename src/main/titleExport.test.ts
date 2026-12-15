import { afterEach, expect, it, vi } from 'vitest';
import type { ActivityLog } from './activityStore';

const names = vi.hoisted(() => ({ release: [] as (() => void)[] }));
vi.mock('./conversationNames', () => ({
  MAX_IDS_PER_CALL: 1,
  conversationNames: { names: (ids: string[]) => new Promise((resolve) => { names.release.push(() => resolve(Object.fromEntries(ids.map((id) => [id, `title ${id}`])))); }) },
}));
const { startTitleExport } = await import('./titleExport');

afterEach(() => { names.release.length = 0; });

it('stops a complete pass at its next chunk without mirroring the partial result', async () => {
  const mirror = vi.fn();
  const log = {
    clickhouseExportsTitles: () => true,
    clickhouseSessions: () => [{ sessionId: 'a', at: '1' }, { sessionId: 'b', at: '2' }, { sessionId: 'c', at: '3' }],
    clickhouseMirrorTitles: mirror,
  } as unknown as ActivityLog;
  const titles = startTitleExport(log);
  await vi.waitFor(() => expect(names.release).toHaveLength(1));
  const stopping = titles.stop();
  names.release[0]!();
  await stopping;
  // One lookup answered; the remaining chunks were never requested and nothing was mirrored.
  expect(names.release).toHaveLength(1);
  expect(mirror).not.toHaveBeenCalled();
});
