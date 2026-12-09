import { expect, it } from 'vitest';
import type { CaptureRecord } from '@shared/archive';
import { queryPlan } from './activitySql.fixture';
import { readArchiveStatus } from './archiveStore';
import { setup, stream, ingest } from './archiveStreams.fixture';
import { parseActivityEvent } from './sse';

/** Renames one fixture capture and continues the journal sequence after `after`. */
function capture(name: string, after: number): CaptureRecord[] {
  return stream(Buffer.from(`request ${name}`), Buffer.from(`response ${name}`))
    .map((r) => ({ ...r, id: `capture-${name}`, traceId: `trace-${name}`, sequence: r.sequence + after }));
}
function captures(names: string[]): CaptureRecord[][] {
  const out: CaptureRecord[][] = [];
  for (const name of names) out.push(capture(name, out.flat().length));
  return out;
}
const observe = (archive: ReturnType<typeof setup>['archive'], record: CaptureRecord, session: string | null) =>
  archive.observe(parseActivityEvent(JSON.stringify({ at: record.startedAt, request_id: record.id, trace_id: record.traceId, session_id: session, model: 'm' }))!);

it('counts a session of v2 wire captures as one conversation and each sessionless capture as its own', () => {
  const { archive } = setup();
  const [a, b, c, d] = captures(['session-a1', 'session-a2', 'session-b', 'no-session']);
  observe(archive, a![0]!, 'session-a');
  observe(archive, b![0]!, 'session-a');
  observe(archive, c![0]!, 'session-b');
  observe(archive, d![0]!, null);
  ingest(archive, [...a!, ...b!, ...c!, ...d!]);
  expect(archive.status()).toMatchObject({ bodies: 4, threads: 3 });
});

it('counts a session whose activity event arrives after its capture', () => {
  const { archive } = setup();
  const [a, b] = captures(['late-1', 'late-2']);
  ingest(archive, [...a!, ...b!]);
  expect(archive.status().threads).toBe(2);
  observe(archive, a![0]!, 'session-late');
  observe(archive, b![0]!, 'session-late');
  expect(archive.status().threads).toBe(1);
});

it('counts legacy over-budget threads by session, not by session and model', () => {
  const { db, archive } = setup();
  const flag = db.prepare("INSERT INTO archive_threads(id,first_at,last_at,over_budget) VALUES(?,'2026-01-01','2026-01-01',1)");
  for (const id of [['s1', 'model-a'], ['s1', 'model-b'], ['s2', 'model-a'], ['trace:single']]) flag.run(JSON.stringify(id));
  db.prepare("INSERT INTO archive_threads(id,first_at,last_at) VALUES(?,'2026-01-01','2026-01-01')").run(JSON.stringify(['s3', 'model-a']));
  expect(archive.status().overBudgetThreads).toBe(3);
});

it('reads conversation counts from covering partial indexes', () => {
  const { db } = setup();
  const plans: string[][] = [];
  const traced = new Proxy(db, { get: (target, key) => key === 'prepare'
    ? (sql: string) => { if (/\bFROM archive_(?:entries|threads)\b/.test(sql)) plans.push(queryPlan(db, sql)); return target.prepare(sql); }
    : (() => { const v: unknown = Reflect.get(target, key, target); return typeof v === 'function' ? v.bind(target) : v; })() });
  readArchiveStatus(traced);
  const counts = plans.filter((plan) => plan.some((step) => /archive_body_sessions|archive_threads_over_budget/.test(step)));
  expect(counts.flat()).toEqual(expect.arrayContaining([
    expect.stringMatching(/USING COVERING INDEX archive_body_sessions\b/),
    expect.stringMatching(/USING COVERING INDEX archive_threads_over_budget\b/),
  ]));
});
