import Database from 'better-sqlite3-multiple-ciphers';
import { expect, it } from 'vitest';
import { EVERY_REQUEST } from '@shared/activityScope';
import { normalizeOutputTiming, OUTPUT_TIMING_VERSION } from '@shared/outputTiming';
import { ACTIVITY_CHANGES_SCHEMA } from './activityChanges';
import { queryDrift } from './driftStore';

it('keeps estimates and measurements from successful proxy streams in separate totals', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE requests (id INTEGER PRIMARY KEY, day TEXT, event TEXT); CREATE TABLE activity_totals (key TEXT);
      CREATE TABLE request_settings (hash TEXT, settings TEXT); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); ${ACTIVITY_CHANGES_SCHEMA}`);
    const insert = db.prepare('INSERT INTO requests(day, event) VALUES (?, ?)');
    const day = '2026-11-02';
    const sample = { provider: 'claude', model: 'opus', stream: true, outputTokens: 12, ttftMs: 100, latencyMs: 180 };
    const outputTiming = normalizeOutputTiming({ version: OUTPUT_TIMING_VERSION, status: 'measured', firstOutputMs: 100,
      lastOutputMs: 120, intervalTokens: 5, intervalTokenBasis: 'cumulative_usage_delta' });
    for (const patch of [{ failed: false }, { failed: false, outputTiming }, { failed: null }, {}, { failed: false, source: 'client-log' }]) {
      insert.run(day, JSON.stringify({ ...sample, ...patch }));
    }
    expect(queryDrift(db, { from: day, to: day, scope: EVERY_REQUEST }).series[0]?.days[0]).toMatchObject({
      decodeCount: 1, decodeTokens: 12, decodeMs: 80,
      measuredDecodeCount: 1, measuredDecodeTokens: 5, measuredDecodeMs: 20,
    });
  } finally { db.close(); }
});

it('tracks each metadata field and client separately, with versions first at equal times', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE requests (id INTEGER PRIMARY KEY, day TEXT, event TEXT); CREATE TABLE activity_totals (key TEXT);
      CREATE TABLE request_settings (hash TEXT, settings TEXT); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); ${ACTIVITY_CHANGES_SCHEMA}`);
    const insert = db.prepare('INSERT INTO requests(day, event) VALUES (?, ?)');
    const prior = '2026-11-01', day = '2026-11-02';
    const add = (day: string, clientVersion: string, settingsHash: string | null, client = 'cli') => {
      insert.run(day, JSON.stringify({ at: `${day}T12:00:00Z`, provider: 'claude', model: 'opus', client, clientVersion, settingsHash }));
    };
    add(prior, 'v1', 's1');
    add(day, 'v2', null);
    add(day, 'other', 'other', 'other-cli');
    add(day, 'v1', 's2');
    add(day, 'v3', 's3');

    const { changes } = queryDrift(db, { from: day, to: day, scope: EVERY_REQUEST }).series[0]!;
    expect(changes.map(({ kind, from, to }) => [kind, from, to])).toEqual([
      ['client-version', 'v1', 'v2'],
      ['client-version', 'v1', 'v3'],
      ['settings', 's1', 's2'],
      ['settings', 's2', 's3'],
    ]);
  } finally { db.close(); }
});

it('counts TTFT only for explicitly streaming proxy replies', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE requests (id INTEGER PRIMARY KEY, day TEXT, event TEXT); CREATE TABLE activity_totals (key TEXT);
      CREATE TABLE request_settings (hash TEXT, settings TEXT); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); ${ACTIVITY_CHANGES_SCHEMA}`);
    const insert = db.prepare('INSERT INTO requests(day, event) VALUES (?, ?)');
    const day = '2026-11-02';
    for (const timing of [{ stream: true, ttftMs: 10 }, { stream: false, ttftMs: 20 }, { ttftMs: 30 }, { stream: 1, ttftMs: 40 }]) {
      insert.run(day, JSON.stringify({ provider: 'claude', model: 'opus', source: 'proxy', ...timing }));
    }
    const { days } = queryDrift(db, { from: day, to: day, scope: EVERY_REQUEST }).series[0]!;
    expect(days[0]).toMatchObject({ ttftSumMs: 10, ttftCount: 1 });
  } finally { db.close(); }
});

it('preserves SQLite sums and series order for fractional measurements and tied reply counts', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE requests (id INTEGER PRIMARY KEY, day TEXT, event TEXT); CREATE TABLE activity_totals (key TEXT);
      CREATE TABLE request_settings (hash TEXT, settings TEXT); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); ${ACTIVITY_CHANGES_SCHEMA}`);
    const insert = db.prepare('INSERT INTO requests(day, event) VALUES (?, ?)');
    const day = '2026-11-02';
    for (const ttftMs of [0.1, 0.2, 0.3]) {
      for (const model of ['sonnet', 'opus']) insert.run(day, JSON.stringify({ provider: 'claude', model, stream: true, ttftMs }));
    }
    const expected = db.prepare("SELECT sum(json_extract(event, '$.ttftMs')) AS total FROM requests WHERE json_extract(event, '$.model') = 'opus'").get() as { total: number };
    const { series } = queryDrift(db, { from: day, to: day, scope: EVERY_REQUEST });
    expect(series.map(({ model }) => model)).toEqual(['opus', 'sonnet']);
    expect(series[0]!.days[0]).toMatchObject({ ttftCount: 3, ttftSumMs: expected.total });
  } finally { db.close(); }
});
