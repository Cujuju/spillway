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

  it('excludes manual reset-credit spends and prefixes Antigravity Gemini window labels', () => {
    const file = tempFile();
    const spentAt = Date.parse('2026-12-28T21:20:30Z');
    const store = createEarlyResetStore(() => file, (id, at) => id === 'claude-manual' && at === spentAt);

    const claudeCred = credential({
      id: 'claude-manual',
      windows: [
        { ...credential().windows[0]!, usedPercent: 0, resetsAt: '2027-01-02T22:43:55Z' },
        { ...credential().windows[0]!, key: 'overage', label: 'Overage', usedPercent: 25, resetsAt: '2027-01-02T22:43:55Z', scoped: true },
      ],
    });
    const agCred = credential({
      id: 'ag-1',
      provider: 'antigravity',
      windows: [{ ...credential().windows[0]!, key: 'ag_summary:gemini-weekly', label: 'Weekly', usedPercent: 0, resetsAt: '2027-01-02T22:43:55Z' }],
    });
    const history: HistorySample[] = [
      {
        at: '2026-12-28T21:16:30Z',
        used: { 'claude-manual': { seven_day: 100, overage: 50 }, 'ag-1': { 'ag_summary:gemini-weekly': 85.26 } },
        resets: { 'claude-manual': { seven_day: Date.parse('2027-01-02T22:43:55Z'), overage: Date.parse('2027-01-02T22:43:55Z') }, 'ag-1': { 'ag_summary:gemini-weekly': Date.parse('2027-01-02T22:43:55Z') } },
      },
      {
        at: '2026-12-28T21:20:30Z',
        used: { 'claude-manual': { seven_day: 0, overage: 25 }, 'ag-1': { 'ag_summary:gemini-weekly': 0 } },
        resets: { 'claude-manual': { seven_day: Date.parse('2027-01-02T22:43:55Z'), overage: Date.parse('2027-01-02T22:43:55Z') }, 'ag-1': { 'ag_summary:gemini-weekly': Date.parse('2027-01-02T22:43:55Z') } },
      },
    ];
    const snap: UsageSnapshot = { fetchedAt: '2026-12-28T21:20:30Z', strategy: 'soonest-reset', credentials: [claudeCred, agCred] };
    const active = store.active(snap, history, Date.parse('2026-12-28T21:20:30Z'));
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      provider: 'antigravity', label: 'Gemini · Weekly', inPlace: true, previousUsedPercent: 85.26, newUsedPercent: 0,
    });
    // Dismissing removes from active() while detected() retains it for graph markers.
    store.dismiss([{
      provider: 'antigravity', accountKey: active[0]!.accountKey, windowKey: 'ag_summary:gemini-weekly',
      resetAt: active[0]!.newResetAt, detectedAt: active[0]!.detectedAt, inPlace: true,
    }]);
    expect(store.active(snap, history, Date.parse('2026-12-28T21:20:30Z'))).toEqual([]);
    expect(store.detected(snap, history, Date.parse('2026-12-28T21:20:30Z'))).toHaveLength(1);
  });

  it('propagates dismissals across a multi-hop chain and terminates cleanly in a cycle', () => {
    const a = createEarlyResetStore(() => tempFile());
    const b = createEarlyResetStore(() => tempFile());
    const c = createEarlyResetStore(() => tempFile());
    let calls = 0;
    const wire = (from: typeof a, peers: (typeof a)[]) => {
      from.setPropagator((added) => {
        for (const peer of peers) {
          calls++;
          peer.dismiss(added, [], { propagate: true });
        }
      });
    };
    // Cycle A <-> B <-> C <-> A
    wire(a, [b, c]);
    wire(b, [a, c]);
    wire(c, [a, b]);

    a.dismiss([{ provider: 'claude', accountKey: 'acct-1', windowKey: 'seven_day', resetAt: Date.parse('2026-12-08T00:00:00Z') }]);
    expect(b.list()).toHaveLength(1);
    expect(c.list()).toHaveLength(1);
    // Finite, bounded propagation (each of 3 nodes broadcasts once to 2 peers = 6 calls, zero loops).
    expect(calls).toBe(6);
  });

  it('corroborates sibling 1%→0% drops, tags multi-account labels, accepts proxy lastReset watermarks, and unions synced peer records', () => {
    const amd = createEarlyResetStore(() => tempFile(), () => false, () => tempFile());
    const mac = createEarlyResetStore(() => tempFile(), () => false, () => tempFile());
    const resetIso = '2027-01-02T22:43:55Z';
    const t1 = '2026-12-28T21:16:30Z';
    const t2 = '2026-12-28T21:20:30Z';
    const credA = credential({
      id: 'claude-a', authIndex: 'a', label: 'Primary', email: 'a@example.com',
      windows: [{ ...credential().windows[0]!, usedPercent: 0, resetsAt: resetIso }],
    });
    const credB = credential({
      id: 'claude-b', authIndex: 'b', label: 'Backup', email: 'b@example.com',
      windows: [{ ...credential().windows[0]!, usedPercent: 0, resetsAt: resetIso }],
    });
    const credC = credential({
      id: 'codex-wm', provider: 'codex', authIndex: 'c', label: 'Codex', email: 'c@example.com',
      windows: [{
        ...credential().windows[0]!, key: 'primary', label: 'Weekly', usedPercent: 12, resetsAt: resetIso,
        lastReset: { detectedAt: t2, previousResetAt: resetIso, newResetAt: resetIso, previousUsedPercent: 80, newUsedPercent: 0 },
      }],
    });
    const history: HistorySample[] = [
      { at: t1, used: { 'claude-a': { seven_day: 80 }, 'claude-b': { seven_day: 1 } }, resets: { 'claude-a': { seven_day: Date.parse(resetIso) }, 'claude-b': { seven_day: Date.parse(resetIso) } } },
      { at: t2, used: { 'claude-a': { seven_day: 0 }, 'claude-b': { seven_day: 0 } }, resets: { 'claude-a': { seven_day: Date.parse(resetIso) }, 'claude-b': { seven_day: Date.parse(resetIso) } } },
    ];
    const snap: UsageSnapshot = { fetchedAt: t2, strategy: 'soonest-reset', credentials: [credA, credB, credC] };
    const amdDetected = amd.detected(snap, history, Date.parse(t2));
    expect(amdDetected).toHaveLength(3);
    // Multi-account Claude credentials get accountLabel; single-account Codex does not.
    expect(amdDetected.find((r) => r.credentialId === 'claude-a')?.accountLabel).toBe('Primary');
    expect(amdDetected.find((r) => r.credentialId === 'claude-b')?.accountLabel).toBe('Backup');
    expect(amdDetected.find((r) => r.credentialId === 'codex-wm')?.accountLabel).toBeUndefined();

    // Syncing AMD's recorded resets lets a waking MacBook with empty local history surface the active resets.
    amd.record(amdDetected, { now: Date.parse(t2) });
    mac.record(amd.records(), { propagate: false, now: Date.parse(t2) });
    const macSnap: UsageSnapshot = {
      fetchedAt: t2, strategy: 'soonest-reset',
      credentials: [
        { ...credA, id: 'mac-claude-a', windows: [{ ...credA.windows[0]!, usedPercent: 15 }] },
        { ...credB, id: 'mac-claude-b', windows: [{ ...credB.windows[0]!, usedPercent: 5 }] },
      ],
    };
    const macDetected = mac.detected(macSnap, [], Date.parse(t2));
    expect(macDetected.map((r) => r.accountLabel).sort()).toEqual(['Backup', 'Primary']);
  });

  it('retracts rebounded dips from stored records, prunes expired records on read, and prefers newer synced resets over older local ones', () => {
    const historyFile = tempFile();
    const store = createEarlyResetStore(() => tempFile(), () => false, () => historyFile);
    const resetIso = '2027-01-02T22:43:55Z';
    const c = credential({ id: 'c-1', authIndex: 'c-1', email: 'u@example.com', windows: [{ ...credential().windows[0]!, usedPercent: 70, resetsAt: resetIso }] });

    // S1: dip 81 -> 70 -> 71 -> 82 within 15m stays provisional (never recorded/synced) and is rejected on rebound.
    const dipSamples: HistorySample[] = [
      { at: '2026-12-28T10:00:00Z', used: { 'c-1': { seven_day: 81 } }, resets: { 'c-1': { seven_day: Date.parse(resetIso) } } },
      { at: '2026-12-28T10:05:00Z', used: { 'c-1': { seven_day: 70 } }, resets: { 'c-1': { seven_day: Date.parse(resetIso) } } },
    ];
    const dipSnap: UsageSnapshot = { fetchedAt: '2026-12-28T10:05:00Z', strategy: 'soonest-reset', credentials: [c] };
    const dipDetected = store.detected(dipSnap, dipSamples, Date.parse('2026-12-28T10:05:00Z'));
    expect(dipDetected).toHaveLength(1);
    store.record(dipDetected, { now: Date.parse('2026-12-28T10:05:00Z') });
    expect(store.records(Date.parse('2026-12-28T10:05:00Z'))).toEqual([]);

    const reboundSamples: HistorySample[] = [
      ...dipSamples,
      { at: '2026-12-28T10:10:00Z', used: { 'c-1': { seven_day: 71 } }, resets: { 'c-1': { seven_day: Date.parse(resetIso) } } },
      { at: '2026-12-28T10:15:00Z', used: { 'c-1': { seven_day: 82 } }, resets: { 'c-1': { seven_day: Date.parse(resetIso) } } },
    ];
    const reboundSnap: UsageSnapshot = { fetchedAt: '2026-12-28T10:15:00Z', strategy: 'soonest-reset', credentials: [{ ...c, windows: [{ ...c.windows[0]!, usedPercent: 82 }] }] };
    store.retractRebounded(reboundSnap, reboundSamples, Date.parse('2026-12-28T10:15:00Z'));
    expect(store.detected(reboundSnap, reboundSamples, Date.parse('2026-12-28T10:15:00Z'))).toEqual([]);
    expect(store.records(Date.parse('2026-12-28T10:15:00Z'))).toEqual([]);

    // S14: genuine peer reset (81 -> 10 at 10:10) is NOT retracted by earlier pre-reset local growth (80 at 10:00 -> 81 at 10:05).
    const preGrowthSamples: HistorySample[] = [
      { at: '2026-12-28T10:00:00Z', used: { 'c-1': { seven_day: 80 } }, resets: { 'c-1': { seven_day: Date.parse(resetIso) } } },
      { at: '2026-12-28T10:05:00Z', used: { 'c-1': { seven_day: 81 } }, resets: { 'c-1': { seven_day: Date.parse(resetIso) } } },
    ];
    const peerSnap: UsageSnapshot = { fetchedAt: '2026-12-28T10:10:00Z', strategy: 'soonest-reset', credentials: [{ ...c, windows: [{ ...c.windows[0]!, usedPercent: 10 }] }] };
    const peerRecord = {
      provider: 'claude', accountKey: accountKeyForCredential(c), windowKey: 'seven_day', label: 'Weekly',
      detectedAt: Date.parse('2026-12-28T10:10:00Z'), previousResetAt: Date.parse(resetIso), newResetAt: Date.parse(resetIso),
      aheadByMs: Date.parse(resetIso) - Date.parse('2026-12-28T10:10:00Z'), previousUsedPercent: 81, newUsedPercent: 10, inPlace: true,
    };
    const peerStore = createEarlyResetStore(() => tempFile(), () => false, () => tempFile());
    peerStore.record([peerRecord], { now: Date.parse('2026-12-28T10:10:00Z') });
    peerStore.retractRebounded(peerSnap, preGrowthSamples, Date.parse('2026-12-28T10:10:00Z'));
    expect(peerStore.records(Date.parse('2026-12-28T10:10:00Z'))).toHaveLength(1);
    expect(peerStore.detected(peerSnap, preGrowthSamples, Date.parse('2026-12-28T10:10:00Z'))).toHaveLength(1);

    // S14 (cached observation): local 81% observed at 10:05 and re-fetched at 10:11 does NOT retract peer's 10:10 reset.
    const cachedAfterPeer: HistorySample[] = [
      ...preGrowthSamples,
      {
        at: '2026-12-28T10:11:00Z',
        used: { 'c-1': { seven_day: 81 } },
        resets: { 'c-1': { seven_day: Date.parse(resetIso) } },
        observed: { 'c-1': { seven_day: Date.parse('2026-12-28T10:05:00Z') } },
      },
    ];
    peerStore.retractRebounded(peerSnap, cachedAfterPeer, Date.parse('2026-12-28T10:11:00Z'));
    expect(peerStore.records(Date.parse('2026-12-28T10:11:00Z'))).toHaveLength(1);

    // S10: local saw 10:05 reset (already dismissed), peer synced newer 10:55 reset sharing same resetAt -> active returns 10:55.
    const localSamples: HistorySample[] = [
      { at: '2026-12-28T10:00:00Z', used: { 'c-1': { seven_day: 80 } }, resets: { 'c-1': { seven_day: Date.parse(resetIso) } } },
      { at: '2026-12-28T10:05:00Z', used: { 'c-1': { seven_day: 0 } }, resets: { 'c-1': { seven_day: Date.parse(resetIso) } } },
    ];
    const snap1055: UsageSnapshot = { fetchedAt: '2026-12-28T10:55:00Z', strategy: 'soonest-reset', credentials: [{ ...c, windows: [{ ...c.windows[0]!, usedPercent: 5 }] }] };
    const acctKey = accountKeyForCredential(c);
    store.dismiss([{ provider: 'claude', accountKey: acctKey, windowKey: 'seven_day', resetAt: Date.parse(resetIso), detectedAt: Date.parse('2026-12-28T10:05:00Z'), inPlace: true }]);
    store.record([{
      provider: 'claude', accountKey: acctKey, windowKey: 'seven_day', label: 'Weekly',
      detectedAt: Date.parse('2026-12-28T10:55:00Z'), previousResetAt: Date.parse(resetIso), newResetAt: Date.parse(resetIso),
      aheadByMs: Date.parse(resetIso) - Date.parse('2026-12-28T10:55:00Z'), previousUsedPercent: 40, newUsedPercent: 0, inPlace: true,
    }], { now: Date.parse('2026-12-28T10:55:00Z') });
    const active = store.active(snap1055, localSamples, Date.parse('2026-12-28T10:55:00Z'));
    expect(active).toHaveLength(1);
    expect(active[0]?.detectedAt).toBe(Date.parse('2026-12-28T10:55:00Z'));

    // S9: 16 days later with no new reset, records() prunes the expired entry automatically.
    const sixteenDaysLater = Date.parse('2026-12-28T10:55:00Z') + 16 * 86_400_000;
    expect(store.records(sixteenDaysLater)).toEqual([]);
  });
});

it('keeps reset alerts and dismissals separate for ambiguous provider logins', () => {
  const store = createEarlyResetStore(() => tempFile(), () => false);
  const a = credential({ id: 'a', authIndex: 'first' });
  const b = credential({ id: 'b', authIndex: 'second', windows: [{ ...a.windows[0]!, usedPercent: 95 }] });
  const snap: UsageSnapshot = { fetchedAt: '2026-12-01T12:01:00Z', strategy: 'soonest-reset', credentials: [a, b] };
  const now = Date.parse(snap.fetchedAt);
  const end = a.windows[0]!.resetsAt!;
  const samples = samplesFor('a', end);
  for (const sample of samples) {
    sample.used.b = { seven_day: 95 };
    sample.resets!.b = { seven_day: Date.parse(end) };
  }
  const detected = store.detected(snap, samples, now);
  store.record(detected, { now });
  expect(store.active(snap, samples, now).map((r) => r.credentialId)).toEqual(['a']);
  store.dismiss([{ provider: a.provider, credentialId: a.id, windowKey: 'seven_day', resetAt: Date.parse(end) }], snap.credentials);
  expect(store.active(snap, samples, now)).toEqual([]);
  expect(store.active(snap, samplesFor('b', end), now).map((r) => r.credentialId)).toEqual(['b']);
});
