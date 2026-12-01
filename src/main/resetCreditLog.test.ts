import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import type { Credential, ResetCredits, UsageSnapshot } from '@shared/types';

const dir = mkdtempSync(path.join(tmpdir(), 'reset-credits-'));
const file = path.join(dir, 'reset-credits.jsonl');
vi.mock('./paths', () => ({ appPaths: { resetCreditLogFile: file }, activityStorage: () => ({ verifyActive: () => undefined }) }));
const { balanceChanges, resetCreditLog } = await import('./resetCreditLog');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const credits = (available: number, applicable = 0, grants?: ResetCredits['grants']): ResetCredits =>
  ({ available, applicable, checkedAt: '2026-12-01T10:00:00Z', expiries: [], ...(grants ? { grants } : {}) });
const snap = (fetchedAt: string, ...credentials: Partial<Credential>[]): UsageSnapshot =>
  ({ fetchedAt, strategy: '', credentials: credentials as Credential[] });
const grant = (id: string, available: number, applicable = 0) =>
  ({ id, label: id, scope: 'general' as const, available, applicable, expiresAt: null, clears: [], givesBackWeekly: null, unavailableReason: null });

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
});

it('appends balances and spends to the file and resumes from it without repeating a balance', () => {
  const codex = { id: 'codex-a', provider: 'codex' as const, resetCredits: credits(3) };
  resetCreditLog.observe(snap('2026-12-01T10:00:00Z', codex));
  resetCreditLog.observe(snap('2026-12-01T10:05:00Z', codex));
  resetCreditLog.use(codex, undefined, 'reset', null);
  resetCreditLog.observe(snap('2026-12-01T10:06:00Z', { ...codex, resetCredits: credits(2) }));
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  expect(lines.map((l) => [l.kind, l.balance?.available ?? l.outcome])).toEqual([['balance', 3], ['use', 'reset'], ['balance', 2]]);
});
