import { expect, it } from 'vitest';
import { PLAN_ALIAS_IGNORE, planAccountAliasKey } from '@shared/planValue';
import { WEEK_MS } from '@shared/quotaValue';
import { BASE, MIN, claudeCred, db, insertReq, sample } from './quotaValue.fixture';
import { estimateQuotaWindows } from './quotaValue';
import { API_KEY_ACCOUNT, accountLinkKey, ambiguousPlanAccountKeys, credentialIdHash, emailAccountMap, planAccounts } from './planAccounts';
import { planMeasurements, type PlanHistory, type PlanRequest } from './planMeasurements';

const account = claudeCred('desktop', 'local', 'Pro');
const laptop = claudeCred('laptop', 'remote', 'Pro');
const accounts = planAccounts([{ ...account, email: 'one@example.org' }]);
const reset = BASE + WEEK_MS;
const model = 'claude-opus-5-5';
const at = (min: number) => BASE + min * MIN;
const reading = (min: number, used: number, end = reset, id = account.id) => sample(min,
  { [id]: { seven_day: used } }, { [id]: { seven_day: end } }, { [id]: { seven_day: at(min) } });
const local = (min: number, costUsd: number) => insertReq(min, {
  costUsd, provider: account.provider, authIndex: account.authIndex, model, effectiveModel: model,
});
const request = (min: number, costUsd: number): PlanRequest => ({
  sourceId: 'other', source: 'proxy', requestId: String(min), provider: account.provider, model, authIndex: laptop.authIndex,
  at: new Date(at(min)).toISOString(), latencyMs: 0, costUsd, inputTokens: 0, outputTokens: 0, cachedTokens: 0,
  cacheWriteTokens: 0, cacheWrite1hTokens: null, cacheWriteLongTokens: null, tier: null,
});
const remote = (min: number, used: number) => ({
  sourceId: 'other',
  sample: { ...reading(min, used, reset, laptop.id), accounts: planAccounts([{ ...laptop, email: ' ONE@example.org ' }]) },
});
const context = (samples: ReturnType<typeof reading>[]) => ({ samples, credentials: [account] });
function measure(
  samples: ReturnType<typeof reading>[],
  history?: Partial<PlanHistory>,
  aliases?: Readonly<Record<string, string>>,
) {
  return db.transaction(() => planMeasurements(db, context(samples), accounts, history ? {
    state: 'ok', localSource: 'here', from: BASE, requests: [], samples: [], ...history,
  } : { state: 'off' }, aliases))();
}

it('pools spend per quota point without letting one expensive interval raise the entire estimate', () => {
  local(1, 10);
  local(6, 10);
  const samples = [reading(0, 0), reading(5, 2), reading(10, 20)];
  expect(estimateQuotaWindows(db, context(samples))[0]!.estimate.usdPerFull).toBeGreaterThan(100);
  expect(measure(samples).summaries[0]!.estimate).toMatchObject({ usdPerFull: 100, observedUsd: 20, observedPercent: 20, intervals: 2 });
});

it('excludes early rollovers and same-deadline credits but uses clean intervals on either side', () => {
  local(1, 5);
  local(6, 500);
  local(11, 10);
  local(16, 500);
  local(21, 15);
  const next = reset + WEEK_MS;
  const readings = [reading(0, 80), reading(5, 85), reading(10, 0), reading(15, 10), reading(20, 1, next), reading(25, 16, next)];
  expect(measure(readings).summaries[0]!.estimate).toMatchObject({ observedPercent: 30, observedUsd: 30, usdPerFull: 100 });
});

it('joins priced requests across machines once and measures shared quota only once', () => {
  local(1, 4);
  const other = request(2, 6);
  const result = measure([reading(0, 0), reading(5, 10)], {
    samples: [remote(0, 0), remote(5, 10)], requests: [other, { ...other, sourceId: 'copy', authIndex: account.authIndex }],
  });
  expect(result.source).toBe('ok');
  expect(result.summaries[0]!.estimate).toMatchObject({ usdPerFull: 100, observedUsd: 10, observedPercent: 10 });
  expect(result.remoteSpend).toMatchObject([{ authIndex: 'local', costUsd: 6 }]);
  expect(measure([reading(0, 0), reading(5, 10)]).summaries[0]!.estimate.observedUsd).toBe(4);
});

it('can measure while the local device was offline and flags unlinked accounts', () => {
  const result = measure([], {
    samples: [remote(0, 0), remote(5, 10)], requests: [request(1, 10), { ...request(2, 20), authIndex: 'other' }],
  });
  expect(result.source).toBe('partial');
  expect(result.summaries[0]!.estimate.usdPerFull).toBe(100);
  expect(result.remoteSpend).toMatchObject([{ authIndex: 'local', costUsd: 10 }]);
});

it('ignores idle Claude polls with two different stale observation times', () => {
  const coupled = (min: number, used: number, id = account.id, weekly = min, fable = min) => sample(min,
    { [id]: { seven_day: used, seven_day_fable: 10 } }, { [id]: { seven_day: reset, seven_day_fable: reset } },
    { [id]: { seven_day: at(weekly), seven_day_fable: at(fable) } });
  local(1, 125);
  local(11, 10);
  const stale = remote(10, 10);
  Object.assign(stale.sample, coupled(10, 10, laptop.id, -5, -10));
  const result = measure([coupled(0, 10), coupled(5, 35), coupled(15, 37)], { samples: [stale] });
  expect(result.summaries[0]!.estimate).toMatchObject({ observedPercent: 27, observedUsd: 135, usdPerFull: 500 });
});

it('keeps the first post-reset interval when a stale poll reports the old reset', () => {
  const boundary = at(10), next = boundary + WEEK_MS;
  const rolled = { ...reading(11, 0, next), observed: { desktop: { seven_day: at(9) } } };
  const stale = remote(12, 80);
  Object.assign(stale.sample, reading(12, 80, boundary + 3000, laptop.id), { observed: { laptop: { seven_day: at(8) } } });
  local(9, 20);
  local(13, 5);
  const result = measure([reading(0, 80, boundary), rolled, reading(15, 5, next)], { samples: [stale] });
  expect(result.summaries[0]?.estimate).toMatchObject({ observedPercent: 5, observedUsd: 5 });
});

it('skips a partial interval that began before the precise ClickHouse cutoff', () => {
  local(6, 15);
  local(12, 5);
  const cached = { ...reading(7, 20), observed: { desktop: { seven_day: at(0) } } };
  const result = measure([cached, reading(10, 30), reading(15, 35)], { from: at(5) });
  expect(result.summaries[0]!.estimate).toMatchObject({ observedPercent: 5, observedUsd: 5 });
});

it.each([null, 'remote', 'local'])('counts a client log with local attribution %s once for the active account', (authIndex) => {
  const event = { ...request(1, 10), source: 'client-log' as const };
  insertReq(1, { source: event.source, provider: account.provider, model, effectiveModel: model, requestId: event.requestId, authIndex, costUsd: 10 });
  db.prepare('INSERT INTO usage_identities (key, event, row_id, source) VALUES (?, ?, ?, ?)')
    .run('client-log:1', JSON.stringify({ authIndex }), 1, event.source);
  const result = measure([reading(0, 0), reading(5, 10)], { samples: [remote(0, 0)], requests: [event] });
  expect(result.summaries[0]?.estimate.observedUsd).toBe(10);
  expect(result.remoteSpend).toHaveLength(authIndex === account.authIndex ? 0 : 1);
});

it('ignores other known logins and API keys when reporting coverage', () => {
  const unrelated = remote(5, 10);
  unrelated.sample.accounts = planAccounts([
    { ...laptop, email: 'different@example.org' },
    { ...laptop, id: 'service', authIndex: 'service', email: null, apiKey: { masked: '***', success: 0, failed: 0 } },
  ]);
  const result = measure([], { samples: [unrelated], requests: [request(1, 10), { ...request(2, 10), authIndex: 'service' }] });
  expect(result).toMatchObject({ source: 'ok', remoteSpend: [], summaries: [] });
});

it('never exports raw email or guesses a match for duplicate provider logins', () => {
  expect(JSON.stringify(accounts)).not.toContain('example.org');
  expect(planAccounts([account, laptop].map(c => ({ ...c, email: 'one@example.org' })))).toEqual({});
});

it('links remote samples and requests through separate accountLinks maps', () => {
  const result = measure([], {
    accountLinks: [{ sourceId: 'other', accounts: planAccounts([{ ...laptop, email: 'one@example.org' }]) }],
    samples: [{ sourceId: 'other', sample: reading(0, 0, reset, laptop.id) }, { sourceId: 'other', sample: reading(5, 10, reset, laptop.id) }],
    requests: [request(1, 10)],
  });
  expect(result.source).toBe('ok');
  expect(result.summaries[0]!.estimate).toMatchObject({ usdPerFull: 100, observedUsd: 10, observedPercent: 10 });
  expect(result.remoteSpend).toMatchObject([{ authIndex: 'local', costUsd: 10 }]);
});

it('keeps a unique active login when a disabled duplicate shares its email', () => {
  const mapped = planAccounts([
    { ...account, email: 'one@example.org', disabled: false },
    { ...laptop, email: 'one@example.org', disabled: true },
  ]);
  expect(Object.keys(mapped)).toEqual([account.id]);
  expect(mapped[account.id]?.authIndex).toBe(account.authIndex);
});

it('resolves stamped per-request accountKey even when an authIndex path was reused, and ignores stamped API keys', () => {
  const key = accounts[account.id]!.key!;
  const conflictLinks = [
    { sourceId: 'other', accounts: planAccounts([{ ...laptop, email: 'one@example.org' }]) },
    { sourceId: 'other', accounts: planAccounts([{ ...laptop, email: 'two@example.org' }]) },
  ];
  const result = measure([reading(0, 0), reading(5, 10)], {
    accountLinks: conflictLinks,
    requests: [
      { ...request(1, 10), accountKey: key },
      { ...request(2, 25), authIndex: 'service', accountKey: API_KEY_ACCOUNT },
    ],
  });
  expect(result.source).toBe('ok');
  expect(result.unmatched).toEqual([]);
  expect(result.remoteSpend).toMatchObject([{ authIndex: account.authIndex, costUsd: 10 }]);
});

it('ignores non-subscription providers without flagging partial coverage', () => {
  const result = measure([], {
    requests: [{ ...request(1, 40), provider: 'openrouter', authIndex: 'or-key' }],
  });
  expect(result.source).toBe('ok');
  expect(result.unmatched).toEqual([]);
  expect(result.remoteSpend).toEqual([]);
});

it('reports unmatched summaries with reasons and resolves them via manual aliases or ignore', () => {
  const unlinked = { ...request(1, 12), sourceId: 'old-box', sourceLabel: 'Windows PC', authIndex: 'win-auth' };
  const unlisted = { ...request(2, 8), sourceId: 'other', sourceLabel: 'MacBook', authIndex: 'removed-auth' };
  const ambiguous = { ...request(3, 5), sourceId: 'reused', sourceLabel: 'Linux', authIndex: 'shared-path' };
  const history: Partial<PlanHistory> = {
    accountLinks: [
      { sourceId: 'other', accounts: planAccounts([{ ...laptop, email: 'one@example.org' }]) },
      { sourceId: 'reused', accounts: planAccounts([{ ...laptop, authIndex: 'shared-path', email: 'one@example.org' }]) },
      { sourceId: 'reused', accounts: planAccounts([{ ...laptop, authIndex: 'shared-path', email: 'two@example.org' }]) },
    ],
    requests: [unlinked, { ...unlinked, requestId: '1b' }, unlisted, ambiguous],
  };

  const before = measure([], history);
  expect(before.source).toBe('partial');
  expect(before.sourceLabels).toEqual({ 'old-box': 'Windows PC', other: 'MacBook', reused: 'Linux' });
  expect(before.unmatched).toMatchObject([
    { sourceId: 'old-box', sourceLabel: 'Windows PC', provider: 'claude', authIndex: 'win-auth', requests: 2, reason: 'no-links' },
    { sourceId: 'reused', sourceLabel: 'Linux', provider: 'claude', authIndex: 'shared-path', requests: 1, reason: 'ambiguous' },
    { sourceId: 'other', sourceLabel: 'MacBook', provider: 'claude', authIndex: 'removed-auth', requests: 1, reason: 'unlisted-auth' },
  ]);

  const aliases = {
    [planAccountAliasKey('old-box', 'claude', 'win-auth')]: account.id,
    [planAccountAliasKey('other', 'claude', 'removed-auth')]: PLAN_ALIAS_IGNORE,
    [planAccountAliasKey('reused', 'claude', 'shared-path')]: account.id,
  };
  const after = measure([], history, aliases);
  expect(after.source).toBe('ok');
  expect(after.unmatched).toEqual([]);
  expect(after.remoteSpend).toMatchObject([{ authIndex: account.authIndex, costUsd: 29 }]);

  // Stale alias pointing to a removed credential falls back cleanly to unmatched.
  const stale = measure([], { requests: [unlinked] }, {
    [planAccountAliasKey('old-box', 'claude', 'win-auth')]: 'deleted-cred',
  });
  expect(stale.source).toBe('partial');
  expect(stale.unmatched).toHaveLength(1);
});

it('resolves expired local requests using persisted local account_links', () => {
  const key = accounts[account.id]!.key!;
  const idHash = credentialIdHash(account.id);
  // Two distinct retired auth indexes sharing one credential_id must both stay bound (no object-key collapse).
  db.prepare('INSERT INTO account_links (key, provider, auth_index, credential_id, account_key, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(accountLinkKey('claude', 'old-local-auth-1'), 'claude', 'old-local-auth-1', idHash, key, new Date(at(0)).toISOString());
  db.prepare('INSERT INTO account_links (key, provider, auth_index, credential_id, account_key, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(accountLinkKey('claude', 'old-local-auth-2'), 'claude', 'old-local-auth-2', idHash, key, new Date(at(0)).toISOString());
  db.prepare('INSERT INTO account_links (key, provider, auth_index, credential_id, account_key, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(accountLinkKey('claude', 'old-api-key'), 'claude', 'old-api-key', null, null, new Date(at(0)).toISOString());
  const result = measure([reading(0, 0), reading(5, 10)], {
    requests: [
      { ...request(1, 6), sourceId: 'here', authIndex: 'old-local-auth-1' },
      { ...request(2, 4), sourceId: 'here', authIndex: 'old-local-auth-2' },
      { ...request(3, 50), sourceId: 'here', authIndex: 'old-api-key' },
    ],
  });
  expect(result.source).toBe('ok');
  expect(result.unmatched).toEqual([]);
  expect(result.summaries[0]!.estimate).toMatchObject({ usdPerFull: 100, observedUsd: 10, observedPercent: 10 });
  // Relinked expired local spend is reattributed to the replacement authIndex in remoteSpend.
  expect(result.remoteSpend).toMatchObject([{ authIndex: account.authIndex, costUsd: 10 }]);
});

it('keeps stamped identities and API-key exclusions ahead of manual slot aliases', () => {
  const otherLocal = claudeCred('desktop-b', 'local-b', 'Pro');
  const twoCreds = [account, otherLocal];
  const twoAccounts = planAccounts([
    { ...account, email: 'one@example.org' },
    { ...otherLocal, email: 'two@example.org' },
  ]);
  const keyB = twoAccounts[otherLocal.id]!.key!;
  const result = db.transaction(() => planMeasurements(
    db,
    { samples: [], credentials: twoCreds },
    twoAccounts,
    {
      state: 'ok',
      localSource: 'here',
      from: BASE,
      samples: [],
      requests: [
        { ...request(1, 2), sourceId: 'other', authIndex: 'shared' },
        { ...request(2, 9), sourceId: 'other', authIndex: 'shared', accountKey: keyB },
        { ...request(3, 50), sourceId: 'other', authIndex: 'shared', accountKey: API_KEY_ACCOUNT },
      ],
    },
    { [planAccountAliasKey('other', 'claude', 'shared')]: account.id },
  ))();
  expect(result.source).toBe('ok');
  expect(result.remoteSpend).toEqual([
    expect.objectContaining({ authIndex: account.authIndex, costUsd: 2 }),
    expect.objectContaining({ authIndex: otherLocal.authIndex, costUsd: 9 }),
  ]);
});

it('keeps emailAccountMap aligned with planAccounts when a disabled duplicate follows an active login', () => {
  const creds = [
    { id: 'a-active', provider: 'antigravity', authIndex: 'auth-active', email: 'owner@example.org', apiKey: null, disabled: false },
    { id: 'z-disabled', provider: 'antigravity', authIndex: 'auth-disabled', email: 'owner@example.org', apiKey: null, disabled: true },
  ];
  const links = planAccounts(creds);
  expect(emailAccountMap(creds, links)).toEqual({ 'antigravity:owner@example.org': 'auth-active' });
});

it('surfaces remote requests matching duplicate active local logins for manual resolution, restores quota samples, and rejects unrelated aliases', () => {
  const dupA = claudeCred('local-1', 'auth-1', 'Pro');
  const dupB = claudeCred('local-2', 'auth-2', 'Pro');
  const unrelated = claudeCred('local-other', 'auth-other', 'Pro');
  const localCreds = [
    { ...dupA, email: 'shared@example.org', apiKey: null, disabled: false },
    { ...dupB, email: 'shared@example.org', apiKey: null, disabled: false },
    { ...unrelated, email: 'other@example.org', apiKey: null, disabled: false },
  ];
  const localAccounts = planAccounts(localCreds);
  const ambiguousKeys = ambiguousPlanAccountKeys(localCreds);
  const remoteKey = planAccounts([{ ...laptop, email: 'shared@example.org' }])[laptop.id]!.key!;
  expect(ambiguousKeys).toEqual({ [remoteKey]: [dupA.id, dupB.id] });

  const history = {
    state: 'ok' as const,
    localSource: 'here',
    from: BASE,
    accountLinkRows: [{
      sourceId: 'other', provider: 'claude', authIndex: 'rem-slot',
      key: remoteKey, credentialIdHash: credentialIdHash(laptop.id),
    }],
    samples: [
      { sourceId: 'other', sample: reading(0, 0, reset, laptop.id) },
      { sourceId: 'other', sample: reading(5, 10, reset, laptop.id) },
    ],
    requests: [{ ...request(1, 14), sourceId: 'other', authIndex: 'rem-slot', accountKey: remoteKey }],
  };
  const before = db.transaction(() => planMeasurements(db, { samples: [], credentials: [dupA, dupB, unrelated] }, localAccounts, history, {}, ambiguousKeys))();
  expect(before.source).toBe('partial');
  expect(before.unmatched).toMatchObject([{
    sourceId: 'other', authIndex: 'rem-slot', requests: 1, reason: 'ambiguous', allowedAccountIds: [dupA.id, dupB.id],
  }]);

  // Unrelated slot alias must NOT receive spend stamped with the duplicate local digest (S1).
  const wrongAlias = db.transaction(() => planMeasurements(
    db, { samples: [], credentials: [dupA, dupB, unrelated] }, localAccounts, history,
    { [planAccountAliasKey('other', 'claude', 'rem-slot')]: unrelated.id },
    ambiguousKeys,
  ))();
  expect(wrongAlias.source).toBe('partial');
  expect(wrongAlias.remoteSpend).toEqual([]);

  // Digest-compatible alias resolves BOTH spend AND remote quota samples (S8).
  const after = db.transaction(() => planMeasurements(
    db, { samples: [], credentials: [dupA, dupB, unrelated] }, localAccounts, history,
    { [planAccountAliasKey('other', 'claude', 'rem-slot')]: dupA.id },
    ambiguousKeys,
  ))();
  expect(after.source).toBe('ok');
  expect(after.unmatched).toEqual([]);
  expect(after.remoteSpend).toMatchObject([{ authIndex: dupA.authIndex, costUsd: 14 }]);
  expect(after.summaries[0]!.estimate).toMatchObject({ usdPerFull: 140, observedUsd: 14, observedPercent: 10 });
});

it('deducts relinked expired local spend from a still-present disabled original account so totals do not double-count', () => {
  const disabledOld = claudeCred('old-disabled', 'old-auth', 'Pro');
  const activeNew = claudeCred('new-active', 'new-auth', 'Pro');
  const creds = [
    { ...disabledOld, email: 'owner@example.org', apiKey: null, disabled: true },
    { ...activeNew, email: 'owner@example.org', apiKey: null, disabled: false },
  ];
  const mapped = planAccounts(creds);
  const ownerKey = mapped[activeNew.id]!.key!;
  const result = db.transaction(() => planMeasurements(
    db,
    { samples: [], credentials: [disabledOld, activeNew] },
    mapped,
    {
      state: 'ok',
      localSource: 'here',
      from: BASE,
      samples: [],
      requests: [{ ...request(1, 10), sourceId: 'here', authIndex: disabledOld.authIndex, accountKey: ownerKey }],
    },
  ))();
  expect(result.source).toBe('ok');
  expect(result.remoteSpend).toEqual([
    expect.objectContaining({ authIndex: activeNew.authIndex, costUsd: 10 }),
    expect.objectContaining({ authIndex: disabledOld.authIndex, costUsd: -10 }),
  ]);
});

it('keeps distinct stamped ambiguous digests on one reused slot separate for manual resolution', () => {
  const a1 = claudeCred('a1', 'auth-a1', 'Pro'), a2 = claudeCred('a2', 'auth-a2', 'Pro');
  const b1 = claudeCred('b1', 'auth-b1', 'Pro'), b2 = claudeCred('b2', 'auth-b2', 'Pro');
  const localCreds = [
    { ...a1, email: 'a@example.org', apiKey: null, disabled: false },
    { ...a2, email: 'a@example.org', apiKey: null, disabled: false },
    { ...b1, email: 'b@example.org', apiKey: null, disabled: false },
    { ...b2, email: 'b@example.org', apiKey: null, disabled: false },
  ];
  const localAccounts = planAccounts(localCreds);
  const ambiguousKeys = ambiguousPlanAccountKeys(localCreds);
  const keyA = planAccounts([{ ...laptop, email: 'a@example.org' }])[laptop.id]!.key!;
  const keyB = planAccounts([{ ...laptop, email: 'b@example.org' }])[laptop.id]!.key!;

  const history = {
    state: 'ok' as const,
    localSource: 'here',
    from: BASE,
    accountLinkRows: [{
      sourceId: 'other', provider: 'claude', authIndex: 'reused-slot',
      key: keyA, credentialIdHash: credentialIdHash('laptop-a'),
    }],
    samples: [],
    requests: [
      { ...request(1, 11), sourceId: 'other', authIndex: 'reused-slot', accountKey: keyA },
      { ...request(2, 13), sourceId: 'other', authIndex: 'reused-slot', accountKey: keyB },
      { ...request(3, 17), sourceId: 'other', authIndex: 'reused-slot' },
    ],
  };
  const before = db.transaction(() => planMeasurements(db, { samples: [], credentials: [a1, a2, b1, b2] }, localAccounts, history, {}, ambiguousKeys))();
  expect(before.source).toBe('partial');
  expect(before.unmatched).toHaveLength(3);
  expect(before.unmatched?.find((u) => u.accountKey === keyA)?.allowedAccountIds).toEqual([a1.id, a2.id]);
  expect(before.unmatched?.find((u) => u.accountKey === keyB)?.allowedAccountIds).toEqual([b1.id, b2.id]);

  // Digest-specific aliases must not absorb the unstamped $17 request on the same slot (S10).
  const digestOnly = db.transaction(() => planMeasurements(
    db, { samples: [], credentials: [a1, a2, b1, b2] }, localAccounts, history,
    {
      [planAccountAliasKey('other', 'claude', 'reused-slot', keyA)]: a1.id,
      [planAccountAliasKey('other', 'claude', 'reused-slot', keyB)]: b2.id,
    },
    ambiguousKeys,
  ))();
  expect(digestOnly.source).toBe('partial');
  expect(digestOnly.unmatched).toMatchObject([{ sourceId: 'other', authIndex: 'reused-slot', requests: 1, reason: 'ambiguous' }]);
  expect(digestOnly.remoteSpend).toEqual([
    expect.objectContaining({ authIndex: a1.authIndex, costUsd: 11 }),
    expect.objectContaining({ authIndex: b2.authIndex, costUsd: 13 }),
  ]);

  // Adding an explicit slot alias resolves the unstamped request independently.
  const after = db.transaction(() => planMeasurements(
    db, { samples: [], credentials: [a1, a2, b1, b2] }, localAccounts, history,
    {
      [planAccountAliasKey('other', 'claude', 'reused-slot', keyA)]: a1.id,
      [planAccountAliasKey('other', 'claude', 'reused-slot', keyB)]: b2.id,
      [planAccountAliasKey('other', 'claude', 'reused-slot')]: a2.id,
    },
    ambiguousKeys,
  ))();
  expect(after.source).toBe('ok');
  expect(after.unmatched).toEqual([]);
  expect(after.remoteSpend).toEqual([
    expect.objectContaining({ authIndex: a1.authIndex, costUsd: 11 }),
    expect.objectContaining({ authIndex: b2.authIndex, costUsd: 13 }),
    expect.objectContaining({ authIndex: a2.authIndex, costUsd: 17 }),
  ]);
});
