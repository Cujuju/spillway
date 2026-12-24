import { homedir } from 'node:os';
import path from 'node:path';
import { ClientLogWatcher } from './clientLogWatcher';
import { clientLogKey, isClientLogFile, shouldSkipClientLogPath, t3UserdataDir, type ClientLogProvider } from './clientLogPaths';
import { readAllAntigravityParents } from './antigravityParents';
import { awaitingConversation, clientFileWork, clientLogFiles, importClientFile, isDirectory, type ImportSink } from './clientLogImport';
export { clientLogFiles, importClientFile, readAntigravityOAuthEmail, type Checkpoint, type ImportSink } from './clientLogImport';

/** Batch streaming appends at the existing cadence. */
export const CLIENT_LOG_POLL_MS = 30_000;
/** Safety net for watchers that hide dropped events (Node on macOS without fsevents). */
export const CLIENT_LOG_RECONCILE_MS = 5 * 60_000;
/** Bounds burst reconciles requested during a scan so watcher overflows cannot spin. */
export const CLIENT_LOG_RECONCILE_DEBOUNCE_MS = 1_000;
/** Bound renderer progress traffic during large individual files. */
const IMPORT_PROGRESS_INTERVAL_MS = 100;

export const clientLogRoots = (): { provider: ClientLogProvider; dir: string }[] => {
  const geminiHome = process.env.GEMINI_HOME || path.join(homedir(), '.gemini');
  const codexHome = process.env.CODEX_HOME || path.join(homedir(), '.codex');
  const t3Userdata = t3UserdataDir();
  return [
    { provider: 'claude', dir: path.join(process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude'), 'projects') },
    { provider: 'codex', dir: path.join(codexHome, 'sessions') },
    { provider: 'codex', dir: path.join(codexHome, 'archived_sessions') },
    { provider: 'antigravity', dir: path.join(t3Userdata, 'providers', 'antigravity') },
    { provider: 'antigravity', dir: path.join(geminiHome, 'antigravity-cli', 'brain') },
    { provider: 'antigravity', dir: path.join(geminiHome, 'antigravity', 'brain') },
  ];
};

export function startClientLogSync(sink: ImportSink, changed: () => void, progress: (p: import('@shared/ipc').ActivityImportState) => void = () => {}): () => Promise<void> {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let running: Promise<void>;
  let active = false;
  let debouncing = false;
  const roots = clientLogRoots().map((root) => {
    const state = { ...root, dirty: new Map<string, string>(), awaiting: new Map<string, string>(), watched: false, reconcile: true, refreshWatch: false, lastReconcile: 0 };
    const watcher = new ClientLogWatcher(root.dir, (file) => state.dirty.set(clientLogKey(file), file),
      () => requestReconcile(state), (file) => isClientLogFile(file, root.provider), (file) => shouldSkipClientLogPath(file, root.provider));
    return Object.assign(state, { watcher });
  });
  function requestReconcile(root: { reconcile: boolean; refreshWatch: boolean }) {
    if (stopped) return;
    root.reconcile = true;
    root.refreshWatch = true;
    if (!active && !debouncing) { clearTimeout(timer); running = scan(); }
  }
  const scan = async () => {
    active = true;
    debouncing = false;
    let dirty = false;
    const state: import('@shared/ipc').ActivityImportState = { state: 'importing', filesDone: 0, filesTotal: 0, recordsImported: 0, error: null };
    const pending: { file: string; root: (typeof roots)[number] }[] = [];
    // A walked directory and its own watcher events can name the same file. Exact paths: case-folding would merge distinct files.
    const queued = new Set<string>();
    // An unreadable directory retries alone on the next poll; a full-root reconcile would re-walk every log each 30 s.
    const unreadable = (root: (typeof roots)[number]) => (dir: string, e: unknown) => {
      root.dirty.set(clientLogKey(dir), dir);
      state.error = `Local usage scan failed: ${String(e)}`;
    };
    const walk = async (dir: string, root: (typeof roots)[number]) => {
      for await (const file of clientLogFiles(dir, root.provider, unreadable(root))) {
        if (stopped) return;
        await queue(file, root);
      }
    };
    /** Counts only files with unread bytes, so progress reflects import work, not every log on disk. */
    const queue = async (file: string, root: (typeof roots)[number]) => {
      // A failed check falls through to the import, which records the error for this file.
      const work = await clientFileWork(file, sink).catch(() => 'import' as const);
      if (work === 'skip') await trackAwaiting(file, root);
      if (work === 'directory') await walk(file, root);
      else if (work === 'import' && !queued.has(path.resolve(file))) {
        queued.add(path.resolve(file));
        pending.push({ file, root });
        state.filesTotal++;
      }
    };
    const trackAwaiting = async (file: string, root: (typeof roots)[number]) => {
      if (root.provider === 'antigravity' && await awaitingConversation(file, sink).catch(() => false)) root.awaiting.set(clientLogKey(file), file);
    };
    let lastProgress = 0;
    const reportProgress = (force = false) => {
      if (state.filesTotal === 0 || (!force && Date.now() - lastProgress < IMPORT_PROGRESS_INTERVAL_MS)) return;
      progress({ ...state });
      lastProgress = Date.now();
    };
    const counted: ImportSink = {
      checkpoint: (file) => sink.checkpoint(file),
      resolveAccount: sink.resolveAccount ? (provider, email) => sink.resolveAccount!(provider, email) : undefined,
      importBatch: (file, checkpoint, events) => {
        const committed = sink.importBatch(file, checkpoint, events);
        dirty = (events.length > 0 && committed !== false) || dirty;
        state.recordsImported += events.length;
        reportProgress();
        return committed;
      },
    };
    try {
      const now = Date.now();
      const work = roots.map((root) => {
        const { reconcile, refreshWatch } = root;
        root.reconcile = false;
        root.refreshWatch = false;
        return { root, reconcile, refreshWatch };
      });
      for (const { root, reconcile, refreshWatch } of work) {
        if (stopped) return;
        // Logs awaiting agy's database are checked each poll: the watcher sees only the logs, not the database.
        const dirtyFiles = [...root.dirty.values(), ...root.awaiting.values()];
        root.dirty.clear();
        root.awaiting.clear();
        const polling = root.watcher.fallback;
        const periodic = root.watcher.needsPeriodicReconcile && now - root.lastReconcile >= CLIENT_LOG_RECONCILE_MS;
        try {
          if (!root.watched || refreshWatch || polling || periodic) {
            await root.watcher.refresh();
            root.watched = true;
          }
          if (reconcile || periodic || polling || root.watcher.fallback) {
            await walk(root.dir, root);
            root.lastReconcile = now;
          } else for (const file of dirtyFiles) {
            if (shouldSkipClientLogPath(file, root.provider)) continue;
            if (isClientLogFile(file, root.provider)) await queue(file, root);
            else {
              // A path that cannot be stat'd stays a local retry, like an unreadable directory.
              const directory = await isDirectory(file).catch((e: unknown) => { unreadable(root)(file, e); return false; });
              if (directory) await walk(file, root);
            }
          }
        } catch (e) {
          root.reconcile = true;
          state.error = `Local usage scan failed: ${String(e)}`;
        }
      }
      // First update after discovery, so the banner never shows a partial total.
      reportProgress(true);
      for (const { file, root } of pending) {
        if (stopped) return;
        try {
          const result = await importClientFile(file, root.provider, counted, () => stopped);
          if (result === 'directory') await walk(file, root);
          else { dirty = result || dirty; await trackAwaiting(file, root); }
        }
        catch (e) { root.dirty.set(clientLogKey(file), file); state.error = `Local usage import failed: ${String(e)}`; console.error('[activity]', file, e); }
        state.filesDone++;
        reportProgress();
      }
      if (sink.relinkParents && !stopped) {
        const parents = await readAllAntigravityParents();
        if (parents.size > 0 && sink.relinkParents(parents)) dirty = true;
      }
      if (dirty && !stopped) changed();
    } catch (e) { state.error = `Local usage scan failed: ${String(e)}`; }
    finally {
      progress({ ...state, state: 'idle' });
      active = false;
      if (!stopped) {
        const scheduledDebounce = roots.some((root) => root.reconcile) && !state.error;
        debouncing = scheduledDebounce;
        timer = setTimeout(() => { running = scan(); }, scheduledDebounce ? CLIENT_LOG_RECONCILE_DEBOUNCE_MS : CLIENT_LOG_POLL_MS);
      }
    }
  };
  running = scan();
  return async () => { stopped = true; clearTimeout(timer); await Promise.all(roots.map((root) => root.watcher.close())); await running; };
}
