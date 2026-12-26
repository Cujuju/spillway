import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { localDay } from '@shared/activityCounts';
import { installCatalogPrices } from '@shared/modelPrices';
import { openActivityDb, openKeyed, type Db } from './activityDb';
import { firstAfter, firstAtOrAfter } from './quotaSpend';
import { loadSpendByAuth } from './retainedSpend';
import { loadRetainedTurns, MAX_INCREMENTAL_ROWS } from './retainedTurns';

const KEY = 'ab'.repeat(32);
const dir = mkdtempSync(path.join(tmpdir(), 'spillway-retained-spend-'));
const BASE = new Date(2026, 10, 23, 10, 0, 0, 0).getTime();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const AUTHS = new Set(['a', 'b']);
let file: string;
let db: Db;
let seq = 0;

beforeEach(() => {
  file = path.join(dir, `${seq++}.db`);
  db = openActivityDb(file, KEY);
});
afterEach(() => { db.close(); installCatalogPrices({}); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function insert(target: Db, minutes: number, authIndex: string, costUsd: number): number {
  const at = new Date(BASE + minutes * MIN).toISOString();
  const event = { at, provider: 'claude', model: 'claude-sonnet-5-5', authIndex, latencyMs: 10, costUsd };
  return Number(target.prepare('INSERT INTO requests (day, failed, event) VALUES (?, 0, ?)').run(localDay(Date.parse(at)), JSON.stringify(event)).lastInsertRowid);
}

/** The in-range events per account, as plain data. */
function spend(target: Db, fromMs = BASE, toMs = BASE + DAY) {
  return Object.fromEntries([...loadSpendByAuth(target, fromMs, toMs, AUTHS)].map(([auth, a]) =>
    [auth, a.events.slice(firstAtOrAfter(a.events, a.fromMs), firstAfter(a.events, a.toMs)).map((e) => [e.atMs, e.costUsd])]));
}

/** What a connection with no cache reads. */
function uncached(fromMs?: number, toMs?: number) {
  const fresh = openKeyed(file, KEY);
  try { return spend(fresh, fromMs, toMs); } finally { fresh.close(); }
}

describe('loadSpendByAuth', () => {
  it('reuses the Compare window, preserving recorded cost and both tails of quota history', () => {
    const middle = BASE + 3 * DAY;
    const end = BASE + 6 * DAY;
    insert(db, 10, 'a', 1);
    const id = insert(db, (middle - BASE) / MIN, 'a', 2);
    insert(db, (end - BASE) / MIN, 'a', 3);
    db.prepare("UPDATE requests SET event = json_set(event, '$.effectiveModel', 'upstream') WHERE id = ?").run(id);
    db.transaction(() => {
      loadRetainedTurns(db, middle, middle, window => {
        expect(window.rows.map(r => r.id)).toEqual([id]);
        // Grouped turns may carry a different cost from usage_identities.
        window.rows[0]!.request.costUsd = 99;
        const account = loadSpendByAuth(db, BASE, end, AUTHS, window).get('a')!;
        expect(account.events.map(e => e.costUsd)).toEqual([1, 2, 3]);
        expect(account.events[1]!.model).toBe('upstream');
      });
    })();
    expect(spend(db, BASE, end)).toEqual(uncached(BASE, end));
    db.prepare('DELETE FROM requests WHERE id = ?').run(id);
    expect(spend(db, BASE, end)).toEqual(uncached(BASE, end));
  });

  it('follows inserts, updates and deletes after the first load', () => {
    const first = insert(db, 10, 'a', 1);
    insert(db, 20, 'b', 2);
    expect(spend(db)).toEqual(uncached());

    insert(db, 30, 'a', 3);
    db.prepare("UPDATE requests SET event = json_set(event, '$.costUsd', 9) WHERE id = ?").run(first);
    db.prepare("UPDATE requests SET event = json_set(event, '$.authIndex', 'a') WHERE json_extract(event, '$.authIndex') = 'b'").run();
    expect(spend(db)).toEqual({ a: [[BASE + 10 * MIN, 9], [BASE + 20 * MIN, 2], [BASE + 30 * MIN, 3]] });

    db.prepare('DELETE FROM requests WHERE id = ?').run(first);
    insert(db, 40, 'b', 4);
    expect(spend(db)).toEqual(uncached());
  });

  it('reads a reused rowid after the highest row is deleted', () => {
    insert(db, 10, 'a', 1);
    const last = insert(db, 20, 'a', 2);
    expect(spend(db)).toEqual(uncached());
    db.prepare('DELETE FROM requests WHERE id = ?').run(last);
    expect(insert(db, 30, 'b', 3)).toBe(last);
    expect(spend(db)).toEqual(uncached());
  });

  it('reads rowids reused after every row was deleted', () => {
    insert(db, 10, 'a', 1);
    insert(db, 20, 'a', 2);
    insert(db, 30, 'a', 3);
    expect(spend(db)).toEqual(uncached());
    db.exec('DELETE FROM requests');
    expect(spend(db)).toEqual({});
    insert(db, 40, 'b', 4);
    insert(db, 50, 'b', 5);
    expect(spend(db)).toEqual(uncached());
  });

  it('reprices unpriced rows when the catalog changes', () => {
    const at = new Date(BASE + 10 * MIN).toISOString();
    const event = { at, provider: 'codex', model: 'gpt-9-test', authIndex: 'a', latencyMs: 10, inputTokens: 1_000_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 };
    db.prepare('INSERT INTO requests (day, failed, event) VALUES (?, 0, ?)').run(localDay(Date.parse(at)), JSON.stringify(event));
    expect(spend(db)).toEqual({ a: [[BASE + 10 * MIN, null]] });
    installCatalogPrices({ 'gpt-9-test': [{ from: null, rates: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1, cacheWriteLong: 1 } }] });
    expect(spend(db)).toEqual({ a: [[BASE + 10 * MIN, 1]] });
  });

  it('reloads when a rollback removed its change log', () => {
    const id = insert(db, 10, 'a', 1);
    expect(() => db.transaction(() => { spend(db); throw new Error('rolled back'); })()).toThrow('rolled back');
    db.prepare("UPDATE requests SET event = json_set(event, '$.costUsd', 5) WHERE id = ?").run(id);
    expect(spend(db)).toEqual({ a: [[BASE + 10 * MIN, 5]] });
  });

  it('reloads after another connection commits', () => {
    const id = insert(db, 10, 'a', 1);
    expect(spend(db)).toEqual(uncached());
    const other = openKeyed(file, KEY);
    try { other.prepare("UPDATE requests SET event = json_set(event, '$.costUsd', 7) WHERE id = ?").run(id); } finally { other.close(); }
    expect(spend(db)).toEqual({ a: [[BASE + 10 * MIN, 7]] });
  });

  it('reloads when more rows change than the log holds', () => {
    for (let i = 0; i <= MAX_INCREMENTAL_ROWS + 1; i++) insert(db, i % 60, 'a', 1);
    expect(spend(db)).toEqual(uncached());
    db.prepare("UPDATE requests SET event = json_set(event, '$.costUsd', 2)").run();
    expect(spend(db)).toEqual(uncached());
  });

  it('limits each call to its range, including a later start day', () => {
    insert(db, 10, 'a', 1);
    insert(db, 2 * 24 * 60, 'a', 2);
    insert(db, 2 * 24 * 60 + 10, 'b', 3);
    expect(spend(db, BASE, BASE + 3 * DAY)).toEqual(uncached(BASE, BASE + 3 * DAY));
    expect(spend(db, BASE + 2 * DAY, BASE + 2 * DAY + 5 * MIN)).toEqual({ a: [[BASE + 2 * DAY, 2]] });
    expect(spend(db, BASE, BASE + 3 * DAY)).toEqual(uncached(BASE, BASE + 3 * DAY));
  });

  it('serves a later start day from the cache that holds it, reloading only for an earlier one', () => {
    insert(db, 10, 'a', 1);
    insert(db, 2 * 24 * 60, 'a', 2);
    const events = (fromMs: number) => loadSpendByAuth(db, fromMs, BASE + 3 * DAY, AUTHS).get('a')!.events;
    const wide = events(BASE);
    expect(events(BASE + 2 * DAY)).toBe(wide);
    expect(spend(db, BASE + 2 * DAY, BASE + 3 * DAY)).toEqual(uncached(BASE + 2 * DAY, BASE + 3 * DAY));
    expect(events(BASE - DAY)).not.toBe(wide);
  });
});
