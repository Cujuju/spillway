import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import type { AgentApiDiscovery } from '@shared/sessionUsage';
import { activityLog } from './activityService';
import { startAgentApi } from './agentApi';
import { t3ThreadSessions } from './conversationNames';
import { quotaContext } from './ipcActivity';
import { appPaths } from './paths';
import { writeFileAtomic } from './settingsStore';

/** 256-bit per-launch read-only bearer token published in agent-api.json. */
const AGENT_API_TOKEN_BYTES = 32;
/** Owner read/write only on POSIX; Windows relies on the per-user profile ACL. */
const PRIVATE_FILE_MODE = 0o600;

let running: Awaited<ReturnType<typeof startAgentApi>> | null = null;

/** Serves docs/agent-api.md and publishes its address and per-launch token; a failure leaves the rest of the app running. */
export async function startAgentApiService(): Promise<void> {
  try {
    const token = randomBytes(AGENT_API_TOKEN_BYTES).toString('base64url');
    const server = await startAgentApi({
      token,
      // The writer worker answers after every append queued before the call.
      sessionUsage: (q) => activityLog.call('sessionUsage', q, quotaContext()),
      threadSessions: t3ThreadSessions,
    });
    const discovery: AgentApiDiscovery = { url: server.url, pid: process.pid, token };
    try {
      writeFileAtomic(appPaths.agentApiFile, JSON.stringify(discovery), { mode: PRIVATE_FILE_MODE });
    } catch (error) {
      await server.close();
      throw error;
    }
    running = server;
  } catch (error) {
    console.error('[agent-api] not started:', error);
  }
}

export function stopAgentApiService(): void {
  rmSync(appPaths.agentApiFile, { force: true });
  void running?.close();
  running = null;
}
