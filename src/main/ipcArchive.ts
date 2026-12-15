import { stopHistory } from './historyService';
import { dialog } from 'electron';
import { activityLog, archiveMigrationState } from './activityService';
import { archiveSync } from './archiveSync';
import { clickhouseStatus, saveClickHouse, diagnoseClickHouse, retryClickHouse, clearClickHouse, cancelClickHouse, withClickHousePaused } from './clickhouseService';
import { diagnosticExporter } from './diagnosticService';
import { exportUsage } from './usageExport';
import { mainWindow } from './window';
import type { Handlers } from './ipcHandlers';

export const archiveHandlers = {
  archiveExportPrepare: (options) => activityLog.call('archiveExportPrepare', options),
  archiveExportStatus: (id) => activityLog.call('archiveExportStatus', id),
  archiveExportCancel: (id) => activityLog.call('archiveExportCancel', id),
  archiveExportSave: async (id) => {
    const job = await activityLog.call('archiveExportStatus', id);
    if (job.state !== 'preview') throw new Error('Prepare a fresh export preview');
    const opts: Electron.SaveDialogOptions = { title: 'Save exported exchanges', defaultPath: 'spillway-exchanges.jsonl', filters: [{ name: 'Exported exchanges (JSON Lines)', extensions: ['jsonl'] }] };
    const w = mainWindow(), result = w ? await dialog.showSaveDialog(w, opts) : await dialog.showSaveDialog(opts);
    return result.canceled || !result.filePath ? activityLog.call('archiveExportCancel', id) : activityLog.call('archiveExportStart', id, result.filePath);
  },
  diagnosticPrepare: (selection) => diagnosticExporter.prepare(selection),
  diagnosticSave: (token) => diagnosticExporter.save(token),
  diagnosticDiscard: (id) => diagnosticExporter.discard(id),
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
