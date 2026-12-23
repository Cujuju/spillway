/** Failure evidence for `packagedCheck.mts`: page state, the app's process tree, a main-process sample and macOS crash reports. */

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Cdp } from '@cujuju/electron-demo-screenshots';
import { sleep } from '@cujuju/electron-demo-screenshots';

// A hung renderer must not stall the report.
const PAGE_STATE_TIMEOUT_MS = 5_000;
const SAMPLE_SECONDS = 5;
// ReportCrash writes the .ips a few seconds after the process dies.
const CRASH_REPORT_WAIT_MS = 15_000;
const CRASH_REPORT_POLL_MS = 500;
const CRASH_FRAMES_SHOWN = 20;
const REPORTS_DIR = path.join(homedir(), 'Library', 'Logs', 'DiagnosticReports');
// The app, its helpers (Spillway Helper (Renderer) ...) and the bundled proxy.
const REPORT_NAME = /^(Spillway|cli-proxy-api)/;

const run = (cmd: string, args: string[]) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (err) { return `${cmd} failed: ${err instanceof Error ? err.message : String(err)}`; }
};

async function pageState(cdp: Cdp | undefined): Promise<string> {
  if (!cdp) return 'no DevTools connection';
  const expression = `JSON.stringify({ url: location.href, readyState: document.readyState, rootHtml: document.getElementById('root')?.innerHTML.length ?? null, text: document.body?.innerText.slice(0, 300) ?? null })`;
  const timeout = sleep(PAGE_STATE_TIMEOUT_MS).then(() => `no answer within ${PAGE_STATE_TIMEOUT_MS / 1000}s`);
  return Promise.race([cdp.eval<string>(expression).catch((err: Error) => `eval failed: ${err.message}`), timeout]);
}

/** The app and every process below it: CPU %, CPU time, RSS, elapsed, command. */
function processTree(root: number): string {
  const rows = run('ps', ['-axo', 'pid=,ppid=,pcpu=,time=,rss=,etime=,command=']).split('\n').map((line) => line.trim()).filter(Boolean);
  const parent = new Map(rows.map((row) => { const [pid, ppid] = row.split(/\s+/); return [Number(pid), Number(ppid)] as const; }));
  const inTree = (pid: number): boolean => pid === root || (pid > 1 && parent.has(pid) && inTree(parent.get(pid)!));
  return rows.filter((row) => inTree(Number(row.split(/\s+/)[0]))).map((row) => row.slice(0, 240)).join('\n');
}

/** Exception and faulting-thread frames from a macOS .ips report (JSON header line, JSON body). */
function summarizeReport(file: string): string {
  try {
    const text = readFileSync(file, 'utf8');
    const body = JSON.parse(text.slice(text.indexOf('\n') + 1)) as {
      procName?: string; exception?: unknown; termination?: unknown; faultingThread?: number;
      usedImages?: { name?: string }[]; threads?: { frames?: { imageIndex: number; imageOffset: number; symbol?: string }[] }[];
    };
    const frames = body.threads?.[body.faultingThread ?? 0]?.frames ?? [];
    const lines = frames.slice(0, CRASH_FRAMES_SHOWN).map((f, i) => `  ${i} ${body.usedImages?.[f.imageIndex]?.name ?? '?'} +0x${f.imageOffset.toString(16)}${f.symbol ? ` ${f.symbol}` : ''}`);
    return [`${body.procName}: ${JSON.stringify(body.exception)} ${JSON.stringify(body.termination)}`, ...lines].join('\n');
  } catch (err) {
    return `unreadable report: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** Copies crash reports written since `since` into `out`; waits for a late report after a crash. */
async function crashReports(since: number, out: string, crashed: boolean): Promise<string> {
  const find = () => (existsSync(REPORTS_DIR) ? readdirSync(REPORTS_DIR) : [])
    .filter((f) => REPORT_NAME.test(f) && statSync(path.join(REPORTS_DIR, f)).mtimeMs >= since);
  const deadline = Date.now() + (crashed ? CRASH_REPORT_WAIT_MS : 0);
  let found = find();
  while (!found.length && Date.now() < deadline) {
    await sleep(CRASH_REPORT_POLL_MS);
    found = find();
  }
  if (!found.length) return 'no crash report';
  for (const f of found) copyFileSync(path.join(REPORTS_DIR, f), path.join(out, f));
  return found.map((f) => `${f}\n${summarizeReport(path.join(REPORTS_DIR, f))}`).join('\n');
}

/** Prints what the app was doing when the check failed and keeps the raw evidence in `out`. */
export async function reportFailure(options: { cdp: Cdp | undefined; pid: number | undefined; alive: boolean; since: number; out: string }): Promise<void> {
  const { cdp, pid, alive, since, out } = options;
  mkdirSync(out, { recursive: true });
  console.error(`packaged: page state ${await pageState(cdp)}`);
  if (alive && pid) {
    console.error(`packaged: process tree\n${processTree(pid)}`);
    const sampleFile = path.join(out, 'main-process.sample.txt');
    run('sample', [String(pid), String(SAMPLE_SECONDS), '-file', sampleFile]);
    console.error(`packaged: main-process sample in ${sampleFile}`);
  }
  console.error(`packaged: crash reports\n${await crashReports(since, out, !alive)}`);
  console.error(`packaged: diagnostics kept in ${out}`);
}

