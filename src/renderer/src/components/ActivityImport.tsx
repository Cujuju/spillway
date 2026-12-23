import { Show } from 'solid-js';
import { activityCompaction, activityImport, archiveMigration } from '../store';
import { byteSize } from '../lib/format';
import { appLocale } from '@shared/timeFormat';
export const importLabel = () => `Importing local usage… ${activityImport().filesDone.toLocaleString(appLocale())} / ${activityImport().filesTotal.toLocaleString(appLocale())} files`;
export const migrating = () => archiveMigration().state === 'migrating';
/** After the last row, the old search index is dropped and its space reclaimed. */
export const migrationLabel = () => archiveMigration().done === archiveMigration().total
  ? 'Upgrading recorded bodies… finishing'
  : `Upgrading recorded bodies… ${archiveMigration().done.toLocaleString(appLocale())} / ${archiveMigration().total.toLocaleString(appLocale())} requests`;
export const MIGRATION_NOTE = 'One-time upgrade to the smaller storage format. Activity and Request capture wait until it finishes.';
export const compacting = () => activityCompaction().state === 'compacting';
/** The copy reaches the live size before its integrity check, so a full copy reads as checking. */
export const compactionLabel = () => activityCompaction().done >= activityCompaction().total
  ? 'Compacting activity data… checking the copy'
  : `Compacting activity data… ${byteSize(activityCompaction().done)} / ${byteSize(activityCompaction().total)}`;
export const COMPACTION_NOTE = 'Copying the activity database without its free space. Activity waits until it finishes; the proxy keeps running.';
export function ActivityImport() {
  return <>
    <Show when={compacting()}><span class="muted" role="status" title={COMPACTION_NOTE}>{compactionLabel()}</span></Show>
    <Show when={activityCompaction().state === 'skipped'}><span class="muted" role="alert">Compaction skipped: {activityCompaction().message}</span></Show>
    <Show when={activityCompaction().state === 'failed'}><span class="muted" role="alert">Compaction failed; the database is unchanged: {activityCompaction().message}</span></Show>
    <Show when={migrating()}><span class="muted" role="status" title={MIGRATION_NOTE}>{migrationLabel()}</span></Show>
    <Show when={activityImport().state === 'importing'}><span class="muted" role="status">{importLabel()}</span></Show>
    <Show when={activityImport().error}><span class="muted" role="alert">{activityImport().error}</span></Show>
  </>;
}
