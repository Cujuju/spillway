import Database from 'better-sqlite3-multiple-ciphers';
import { expect, it } from 'vitest';
import { EVERY_REQUEST } from '@shared/activityScope';
import { queryDrift } from './driftStore';

it('tracks each metadata field and client separately, with versions first at equal times', () => {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE requests (id INTEGER PRIMARY KEY, day TEXT, event TEXT); CREATE TABLE request_settings (hash TEXT, settings TEXT)');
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
