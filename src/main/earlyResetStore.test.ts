import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Credential, HistorySample, UsageSnapshot } from '@shared/types';
import { accountKeyForCredential, createEarlyResetStore } from './earlyResetStore';

const dirs: string[] = [];
function tempFile() {
  const dir = mkdtempSync(path.join(tmpdir(), 'spillway-er-'));
  dirs.push(dir);
  return path.join(dir, 'early-resets.json');
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function credential(overrides: Partial<Credential> = {}): Credential {
  return {
    id: 'cred-1',
    name: 'claude-1.json',
    authIndex: '/macbook/claude-1.json',
    provider: 'claude',
    label: 'alice@example.com',
    note: null,
    email: 'alice@example.com',
    lastUsedAt: null,
    disabled: false,
    canRefresh: true,
    nextPick: false,
    status: 'active',
    statusMessage: null,
    priority: 0,
    cooldownUntil: null,
    observedAt: null,
    preferred: false,
    weight: 1,
    plan: null,
    resetCredits: null,
    windows: [{
      key: 'seven_day',
      label: 'Weekly',
      usedPercent: 10,
      resetsAt: '2026-12-08T12:00:00Z',
      status: 'allowed',
      durationMs: 7 * 86_400_000,
      scoped: false,
      resetCadence: 'fixed',
    }],
    ...overrides,
  };
}

function samplesFor(credId: string, resetAtIso: string): HistorySample[] {
  return [
    {
      at: '2026-12-01T11:55:00Z',
      used: { [credId]: { seven_day: 65 } },
      resets: { [credId]: { seven_day: Date.parse('2026-12-03T12:00:00Z') } },
    },
    {
      at: '2026-12-01T12:00:00Z',
      used: { [credId]: { seven_day: 10 } },
      resets: { [credId]: { seven_day: Date.parse(resetAtIso) } },
    },
  ];
}

describe('earlyResetStore', () => {
  it('syncs dismissal across different machine-local credential IDs and slight reset skew', () => {
    const fileA = tempFile();
    const fileB = tempFile();
    const storeA = createEarlyResetStore(() => fileA);
    const storeB = createEarlyResetStore(() => fileB);

    const credMacBook = credential({ id: 'mac-id', authIndex: '/Users/a/claude.json' });
    const credMacBookAmd = credential({ id: 'amd-id', authIndex: '/home/b/claude.json' });
    expect(accountKeyForCredential(credMacBook)).toBe(accountKeyForCredential(credMacBookAmd));

    const snapA: UsageSnapshot = { fetchedAt: '2026-12-01T12:01:00Z', strategy: 'soonest-reset', credentials: [credMacBook] };
    const snapB: UsageSnapshot = {
      fetchedAt: '2026-12-01T12:01:02Z',
      strategy: 'soonest-reset',
      credentials: [{
        ...credMacBookAmd,
        windows: [{ ...credMacBookAmd.windows[0]!, resetsAt: '2026-12-08T12:00:04Z' }],
      }],
    };
    const histA = samplesFor('mac-id', '2026-12-08T12:00:00Z');
    const histB = samplesFor('amd-id', '2026-12-08T12:00:04Z');

    expect(storeA.active(snapA, histA, Date.parse('2026-12-01T12:01:00Z'))).toHaveLength(1);
    expect(storeB.active(snapB, histB, Date.parse('2026-12-01T12:01:02Z'))).toHaveLength(1);

    // Propagate from A to B.
    const propagate = vi.fn((added) => {
      storeB.dismiss(added, [], { propagate: false });
    });
    storeA.setPropagator(propagate);

    storeA.dismiss([{
      provider: 'claude',
      credentialId: 'mac-id',
      windowKey: 'seven_day',
      resetAt: Date.parse('2026-12-08T12:00:00Z'),
    }], snapA.credentials);

    expect(propagate).toHaveBeenCalledTimes(1);
    expect(storeA.active(snapA, histA, Date.parse('2026-12-01T12:01:00Z'))).toEqual([]);
    expect(storeB.active(snapB, histB, Date.parse('2026-12-01T12:01:02Z'))).toEqual([]);

    // Re-reading from disk preserves dismissals.
    const reloaded = createEarlyResetStore(() => fileB);
    expect(reloaded.active(snapB, histB, Date.parse('2026-12-01T12:01:02Z'))).toEqual([]);
  });
});
