import { activityRead, cancelTranscriptRead, prepareThinkingTest } from './historyService';
import { activityLog } from './activityService';
import { proxy } from './proxySupervisor';
import { proxyIdentity } from './proxyIdentity';
import { ThinkingTestRunner } from './thinkingTestRunner';
import type { TestPlanRequest } from '@shared/thinkingTest';

export const thinkingTestRunner = new ThinkingTestRunner(() => {
  const status = proxy.getStatus(), clientApiKey = proxyIdentity().clientApiKeys[0];
  if (status.state !== 'running' || !status.endpoint || !clientApiKey) throw new Error('Start the local proxy before testing');
  return { endpoint: status.endpoint, clientApiKey };
}, (test) => activityLog.call('thinkingTestSave', test), fetch,
  (id, operation, snapshot) => activityLog.call('contextSave', id, operation, snapshot));
let generation = 0, deleting = false;
export async function thinkingTestPlan(req: TestPlanRequest) {
  if (deleting) throw new Error('Activity deletion in progress');
  const revision = generation, prepared = await prepareThinkingTest(req);
  if (!prepared) return null;
  if (generation !== revision) throw new Error('Thinking test planning canceled');
  return thinkingTestRunner.prepare(prepared);
}
export async function thinkingTests() { return { ...await activityRead('thinkingTests'), ...thinkingTestRunner.current() }; }
export async function clearThinkingTests<T>(operation: () => Promise<T>): Promise<T> {
  generation++;
  deleting = true;
  cancelTranscriptRead();
  try { await thinkingTestRunner.clear(); return await operation(); }
  finally { generation++; deleting = false; }
}

const removing = new Set<string>();
export async function thinkingContextLoad(id: string, revision: number) {
  if (deleting || removing.has(id)) throw new Error('Deletion in progress');
  const before = generation;
  const snapshot = await activityLog.call('contextLoad', id, revision);
  if (generation !== before) throw new Error('Case load canceled');
  return thinkingTestRunner.restore(id, snapshot);
}
export async function thinkingContextDelete(id: string) {
  if (removing.has(id)) throw new Error('Deletion in progress');
  removing.add(id);
  generation++;
  try {
    await thinkingTestRunner.invalidateCase(id);
    await activityLog.call('contextDelete', id);
  } finally { removing.delete(id); }
}
