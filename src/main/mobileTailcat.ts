import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { bundledTailcatPath } from './paths';

const START_TIMEOUT_MS = 18_000;
const STOP_TIMEOUT_MS = 2_000;

export async function startMobileTailcat(target: string, identity: unknown) {
  const child = spawn(bundledTailcatPath(), { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let exited = false;
  const closed = new Promise<void>((resolve) => child.once('close', () => { exited = true; resolve(); }));
  const lines = createInterface({ input: child.stdout });
  try {
    const ready = await new Promise<{ address: string; identity: Record<string, unknown> }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Tailcat startup timed out.')), START_TIMEOUT_MS);
      const fail = () => { clearTimeout(timer); reject(new Error('The Tailcat host could not start.')); };
      child.on('error', fail);
      child.stdin.on('error', fail);
      lines.once('close', fail);
      lines.once('line', (line) => {
        clearTimeout(timer);
        try {
          const result = JSON.parse(line);
          if (typeof result?.address !== 'string' || !result.address || !result.identity?.Private) throw new Error('Invalid Tailcat identity.');
          resolve(result);
        } catch {
          reject(new Error('The Tailcat host returned invalid configuration.'));
        }
      });
      child.stdin.write(JSON.stringify({ target, identity }) + '\n');
    });
    return {
      ...ready,
      get active() { return !exited; },
      async close() {
        if (exited) return;
        child.stdin.end();
        const timer = setTimeout(() => child.kill(), STOP_TIMEOUT_MS);
        try { await closed; } finally { clearTimeout(timer); }
      },
    };
  } catch (error) {
    child.kill();
    await closed;
    throw error;
  } finally {
    lines.close();
  }
}
