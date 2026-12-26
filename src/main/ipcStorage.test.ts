import { expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ state: 'compacting', open: vi.fn(async () => ({ canceled: true, filePaths: [] })) }));
vi.mock('electron', () => ({ dialog: { showOpenDialog: mock.open } }));
vi.mock('./activityService', () => ({ activityCompactionState: () => ({ state: mock.state }) }));
vi.mock('./paths', () => ({ activityStorage: () => ({ directory: '/data' }), appPaths: {} }));
vi.mock('./quit', () => ({ requestQuit: vi.fn() }));
vi.mock('./rpcHandlers', () => ({ activityCompactionStatus: vi.fn() }));
vi.mock('./window', () => ({ isQuitting: () => false, mainWindow: () => null }));
const { moveActivityStorage } = await import('./ipcStorage');

it('does not offer to move the database while it compacts', async () => {
  await moveActivityStorage();
  expect(mock.open).not.toHaveBeenCalled();
  mock.state = 'done';
  await moveActivityStorage();
  expect(mock.open).toHaveBeenCalledOnce();
});
