import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import type { Credential, ResetCredits, UsageSnapshot } from '@shared/types';

const dir = mkdtempSync(path.join(tmpdir(), 'reset-credits-'));
const file = path.join(dir, 'reset-credits.jsonl');
const storage = { offline: false };
vi.mock('./paths', () => ({
  appPaths: { resetCreditLogFile: file },
  activityStorage: () => ({ verifyActive: () => { if (storage.offline) throw new Error('storage offline'); } }),
}));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, writeSync: vi.fn(fs.writeSync) };
});
const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
const { balanceChanges, mergeResetCreditLogs, resetCreditLog, wasResetCreditSpend } = await import('./resetCreditLog');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const credits = (available: number, applicable = 0, grants?: ResetCredits['grants']): ResetCredits =>
  ({ available, applicable, checkedAt: '2026-12-01T10:00:00Z', expiries: [], ...(grants ? { grants } : {}) });
const snap = (fetchedAt: string, ...credentials: Partial<Credential>[]): UsageSnapshot =>
  ({ fetchedAt, strategy: '', credentials: credentials as Credential[] });
const grant = (id: string, available: number, applicable = 0) =>
  ({ id, label: id, scope: 'general' as const, available, applicable, expiresAt: null, clears: [], givesBackWeekly: null, unavailableReason: null });
/** Every line in the log, parsed; throws on a broken one. */
const logged = () => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
/** Bytes a disk-full write gets out before it fails: part of the first entry. */
const SHORT_WRITE_BYTES = 10;

it('logs a balance once per change in held credits, for any provider that reports them', () => {
  const last = new Map<string, string>();
  const codex = { id: 'codex-a', provider: 'codex' as const };
  const claude = { id: 'claude-a', provider: 'claude' as const };
  const first = balanceChanges(snap('t1', { ...codex, resetCredits: credits(2) }, { ...claude, resetCredits: credits(1, 0, [grant('g', 1)]) }, { id: 'x', provider: 'gemini', resetCredits: null }), last);
  expect(first.map((e) => e.credentialId)).toEqual(['codex-a', 'claude-a']);
  // Only usability changed: a limit was hit, the balance didn't move.
  expect(balanceChanges(snap('t2', { ...codex, resetCredits: credits(2, 1) }, { ...claude, resetCredits: credits(1, 1, [grant('g', 1, 1)]) }), last)).toEqual([]);
  const spent = balanceChanges(snap('t3', { ...codex, resetCredits: credits(1) }, { ...claude, resetCredits: credits(1, 0, [grant('g', 0), grant('h', 1)]) }), last);
  expect(spent).toMatchObject([
    { at: 't3', kind: 'balance', credentialId: 'codex-a', provider: 'codex', balance: { available: 1 } },
    { at: 't3', kind: 'balance', credentialId: 'claude-a', balance: { grants: [{ id: 'g', available: 0 }, { id: 'h', available: 1 }] } },
  ]);
  // Same grants in another order: no change.
  expect(balanceChanges(snap('t4', { ...claude, resetCredits: credits(1, 0, [grant('h', 1), grant('g', 0)]) }), last)).toEqual([]);
});

it('merges two logs with each entry once, oldest first', () => {
  const entry = (at: string, available: number) =>
    ({ at, kind: 'balance' as const, credentialId: 'c', provider: 'codex', checkedAt: at, balance: { available, applicable: 0, expiries: [] } });
  const shared = entry('2026-12-01T10:00:00Z', 3);
  const merged = mergeResetCreditLogs([shared, entry('2026-12-01T12:00:00Z', 1)], [entry('2026-12-01T11:00:00Z', 2), { ...shared }]);
  expect(merged.map((e) => e.at)).toEqual(['2026-12-01T10:00:00Z', '2026-12-01T11:00:00Z', '2026-12-01T12:00:00Z']);
});

it('keeps entries through failed and short writes without repeating or splitting one, and resumes from the file', async () => {
  const codex = { id: 'codex-a', provider: 'codex' as const, resetCredits: credits(3) };
  resetCreditLog.observe(snap('2026-12-01T10:00:00Z', codex));
  resetCreditLog.observe(snap('2026-12-01T10:05:00Z', codex));
  storage.offline = true;
  resetCreditLog.use(codex, undefined, 'reset', null);
  expect(logged()).toHaveLength(1);
  storage.offline = false;
  vi.mocked(writeSync)
    .mockImplementationOnce(((fd: number, data: Buffer) => actualFs.writeSync(fd, data.subarray(0, SHORT_WRITE_BYTES))) as typeof writeSync)
    .mockImplementationOnce(() => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); });
  resetCreditLog.observe(snap('2026-12-01T10:06:00Z', { ...codex, resetCredits: credits(2) }));
  resetCreditLog.observe(snap('2026-12-01T10:10:00Z', { ...codex, resetCredits: credits(2) }));
  expect(logged().map((l) => [l.kind, l.balance?.available ?? l.outcome])).toEqual([['balance', 3], ['use', 'reset'], ['balance', 2]]);
  // The process stopped mid-write; a fresh one reads the last balance back and starts a new line.
  appendFileSync(file, '{"at":"2026-12-01T10:11:00Z","ki');
  vi.resetModules();
  const reloaded = (await import('./resetCreditLog')).resetCreditLog;
  reloaded.observe(snap('2026-12-01T10:15:00Z', { ...codex, resetCredits: credits(2) }));
  reloaded.observe(snap('2026-12-01T10:20:00Z', { ...codex, resetCredits: credits(1) }));
  const lines = readFileSync(file, 'utf8').split('\n');
  expect(lines.filter((l) => l.endsWith('}')).map((l) => JSON.parse(l).balance?.available ?? JSON.parse(l).outcome)).toEqual([3, 'reset', 2, 1]);
});

it('ignores expired credits, scopes spends to grant.clears, and covers external spend balance-check intervals', () => {
  const t = (iso: string) => Date.parse(iso);
  // Credit expired between 10:00 and 10:10 -> NOT a manual spend.
  const expiredEntries = [
    { at: '2026-12-28T10:00:00Z', kind: 'balance' as const, credentialId: 'c', provider: 'claude', checkedAt: '2026-12-28T10:00:00Z',
      balance: { available: 1, applicable: 0, expiries: ['2026-12-28T10:05:00Z'] } },
    { at: '2026-12-28T10:10:00Z', kind: 'balance' as const, credentialId: 'c', provider: 'claude', checkedAt: '2026-12-28T10:10:00Z',
      balance: { available: 0, applicable: 0, expiries: [] } },
  ];
  expect(wasResetCreditSpend(expiredEntries, 'c', t('2026-12-28T10:06:00Z'), 'seven_day')).toBe(false);

  // External 5-hour credit spend observed 45 minutes later: suppresses five_hour inside [10:00, 10:45], not seven_day.
  const scopedEntries = [
    { at: '2026-12-28T10:00:00Z', kind: 'balance' as const, credentialId: 'c', provider: 'claude', checkedAt: '2026-12-28T10:00:00Z',
      balance: { available: 1, applicable: 1, expiries: [], grants: [{ id: 'g5h', label: '5h', available: 1, applicable: 1, expiresAt: null, clears: ['five_hour'] }] } },
    { at: '2026-12-28T10:45:00Z', kind: 'balance' as const, credentialId: 'c', provider: 'claude', checkedAt: '2026-12-28T10:45:00Z',
      balance: { available: 0, applicable: 0, expiries: [], grants: [{ id: 'g5h', label: '5h', available: 0, applicable: 0, expiresAt: null, clears: ['five_hour'] }] } },
  ];
  expect(wasResetCreditSpend(scopedEntries, 'c', t('2026-12-28T10:15:00Z'), 'five_hour')).toBe(true);
  expect(wasResetCreditSpend(scopedEntries, 'c', t('2026-12-28T10:15:00Z'), 'seven_day')).toBe(false);

  // S8: grant-only expiry (empty aggregate `expiries`, including when next balance omits `grants`) must not be mistaken for a manual spend.
  const grantOnlyExpiry = [
    { at: '2026-12-28T10:00:00Z', kind: 'balance' as const, credentialId: 'c', provider: 'claude', checkedAt: '2026-12-28T10:00:00Z',
      balance: { available: 1, applicable: 0, expiries: [], grants: [{ id: 'g1', label: 'Promo', available: 1, applicable: 0, expiresAt: '2026-12-28T10:05:00Z', clears: ['seven_day'] }] } },
    { at: '2026-12-28T10:10:00Z', kind: 'balance' as const, credentialId: 'c', provider: 'claude', checkedAt: '2026-12-28T10:10:00Z',
      balance: { available: 0, applicable: 0, expiries: [] } },
  ];
  expect(wasResetCreditSpend(grantOnlyExpiry, 'c', t('2026-12-28T10:06:00Z'), 'seven_day')).toBe(false);
});

it('recognizes a manual reset when the first lookup precedes a successful retry', async () => {
  vi.resetModules();
  const { resetCreditLog: log, readResetCreditLog } = await import('./resetCreditLog');
  const account = { id: 'pending', provider: 'codex' as const };
  const now = Date.now();
  const observe = () => log.observe(snap(new Date(now).toISOString(), { ...account, resetCredits: credits(1) }));
  observe();
  storage.offline = true;
  try {
    log.use(account, undefined, 'reset', null);
    observe();
    expect.soft(log.wasManualSpend(account.id, now)).toBe(true);
  } finally { storage.offline = false; }
  observe();
  expect(readResetCreditLog().filter((e) => e.credentialId === account.id && e.kind === 'use')).toHaveLength(1);
  expect(log.wasManualSpend(account.id, now)).toBe(true);
});
