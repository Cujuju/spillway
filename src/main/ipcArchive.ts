import { stopHistory } from './historyService';
import { activityLog, archiveMigrationState } from './activityService';
import { archiveSync } from './archiveSync';
import { clickhouseStatus, saveClickHouse, diagnoseClickHouse, retryClickHouse, clearClickHouse, cancelClickHouse, withClickHousePaused } from './clickhouseService';
import { exportUsage } from './usageExport';
import type { Handlers } from './ipcHandlers';

export const archiveHandlers = {
  archiveExportPrepare: (options) => activityLog.call('archiveExportPrepare', options),
  archiveExportStatus: (id) => activityLog.call('archiveExportStatus', id),
  archiveExportCancel: (id) => activityLog.call('archiveExportCancel', id),
  archiveMigrationState: () => archiveMigrationState(),
  archiveDetail: (id) => activityLog.call('archiveDetail', id),
  archiveStatus: async () => ({ ...await activityLog.call('archiveStorage'), syncError: archiveSync.error, syncLagAt: archiveSync.lagAt ?? null }),
  archiveExportWarning: () => activityLog.call('archiveExportWarning'),
  archivePolicy: (p) => withClickHousePaused(async () => { const status = await activityLog.call('archivePolicy', p); await archiveSync.refresh(); return status; }),
  archiveClear: () => withClickHousePaused(async () => { const { policy } = await activityLog.call('archiveStatus'); await activityLog.call('archivePolicy', { ...policy, captureBodies: false }); await archiveSync.clear(); }),
  clickhouseStatus,
  clickhouseSave: async (config, credentials) => {
    stopHistory();
    const status = await saveClickHouse(config, credentials);
    stopHistory();
    exportUsage(true);
    return status;
  },
  clickhouseDiagnose: diagnoseClickHouse, clickhouseRetry: retryClickHouse, clickhouseClear: clearClickHouse,
  clickhouseCancel: () => cancelClickHouse(),
} satisfies Partial<Handlers>;
