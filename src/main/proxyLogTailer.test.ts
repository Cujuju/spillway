import { appendFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LogBuffer } from './logBuffer';
import { ProxyLogTailer } from './proxyLogTailer';

const dirs: string[] = [];
const makeLogFile = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'spillway-tailer-test-'));
  dirs.push(dir);
  return path.join(dir, 'proxy.log');
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('ProxyLogTailer', () => {
  it('tails continuous proxy logs from start, across appends, and after truncation', () => {
    const file = makeLogFile();
    writeFileSync(file, 'boot line 1\n');
    const logs = new LogBuffer();
    const tailer = new ProxyLogTailer();
    try {
      tailer.start(file, { fromStart: true, pollMs: 60_000, onChunk: (chunk) => { logs.push('stdout', chunk); } });
      expect(logs.all().map((l) => l.text)).toEqual(['boot line 1']);

      appendFileSync(file, 'request completed ✓\nline 3\n');
      tailer.poll();
      expect(logs.all().map((l) => l.text)).toEqual(['boot line 1', 'request completed ✓', 'line 3']);

      // Truncation resets offset to 0 without losing new lines.
      truncateSync(file, 0);
      appendFileSync(file, 'after rotate\n');
      tailer.poll();
      expect(logs.all().map((l) => l.text)).toContain('after rotate');
    } finally {
      tailer.stop();
    }
  });

  it('backfills recent tail lines continuously when adopting an existing log across handoff', () => {
    const file = makeLogFile();
    const padding = `${'x'.repeat(100)}\n`.repeat(1500); // > 128 KB
    writeFileSync(file, `${padding}pre-handoff-line\n`);
    const logs = new LogBuffer();
    const tailer = new ProxyLogTailer();
    try {
      tailer.start(file, { fromStart: false, pollMs: 60_000, onChunk: (chunk) => { logs.push('stdout', chunk); } });
      expect(logs.all().at(-1)?.text).toBe('pre-handoff-line');

      // Proxy keeps writing during/after handoff without any pipe break.
      appendFileSync(file, 'post-handoff-line\n');
      tailer.poll();
      const texts = logs.all().map((l) => l.text);
      expect(texts.slice(-2)).toEqual(['pre-handoff-line', 'post-handoff-line']);
    } finally {
      tailer.stop();
    }
  });
});
