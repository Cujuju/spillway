import { rmSync } from 'node:fs';
import { activityLog } from './activityService';
import { startAgentApi } from './agentApi';
import { t3ThreadSessions } from './conversationNames';
import { quotaContext } from './ipc';
import { appPaths } from './paths';
import { getSecrets, writeFileAtomic } from './settingsStore';

let running: Awaited<ReturnType<typeof startAgentApi>> | null = null;

/** Serves docs/agent-api.md and publishes its address; a failure leaves the rest of the app running. */
export async function startAgentApiService(): Promise<void> {
  try {
    running = await startAgentApi({
      key: () => getSecrets().managementKey,
      // The writer worker answers after every append queued before the call.
      sessionUsage: (q) => activityLog.call('sessionUsage', q, quotaContext()),
      threadSessions: t3ThreadSessions,
    });
    writeFileAtomic(appPaths.agentApiFile, JSON.stringify({ url: running.url, pid: process.pid }));
  } catch (error) {
    console.error('[agent-api] not started:', error);
  }
}

export function stopAgentApiService(): void {
  rmSync(appPaths.agentApiFile, { force: true });
  void running?.close();
  running = null;
}
