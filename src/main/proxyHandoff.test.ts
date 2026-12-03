import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeStartupEnvHash, consumeProxyHandoff, writeProxyHandoff } from './proxyHandoff';

const dirs: string[] = [];
const makeFile = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'spillway-handoff-test-'));
  dirs.push(dir);
  return path.join(dir, 'handoff.json');
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('proxyHandoff', () => {
  const dbKey = randomBytes(32).toString('hex');

  it('encrypts handoffToken at rest (0600) and atomically consumes handoff.json once', () => {
    const file = makeFile();
    const token = randomBytes(32).toString('hex');
    const now = Date.parse('2026-12-03T06:00:00.000Z');
    const state = {
      port: 8317,
      pid: 4242,
      binaryHash: 'a'.repeat(64),
      envHash: 'b'.repeat(64),
      handoffToken: token,
      lastEventId: 'deadbeef01234567-42',
      expiresAt: '2026-12-03T06:01:00.000Z',
    };

    writeProxyHandoff(file, state, dbKey);
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain(token);
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }

    const consumed = consumeProxyHandoff(file, dbKey, now);
    expect(consumed).toEqual({ state, expired: false });
    expect(existsSync(file)).toBe(false);
    // Single-consume: a second read returns null.
    expect(consumeProxyHandoff(file, dbKey, now)).toBeNull();
  });

  it('flags expired leases and rejects wrong keys or tampered tokens', () => {
    const file = makeFile();
    const state = {
      port: 8317,
      pid: 4242,
      binaryHash: 'a'.repeat(64),
      envHash: 'b'.repeat(64),
      handoffToken: randomBytes(32).toString('hex'),
      lastEventId: null,
      expiresAt: '2026-12-03T06:01:00.000Z',
    };

    writeProxyHandoff(file, state, dbKey);
    const expired = consumeProxyHandoff(file, dbKey, Date.parse('2026-12-03T06:02:00.000Z'));
    expect(expired).toEqual({ state, expired: true });

    // Wrong database key fails decryption and deletes the file.
    writeProxyHandoff(file, state, dbKey);
    expect(consumeProxyHandoff(file, randomBytes(32).toString('hex'))).toBeNull();
    expect(existsSync(file)).toBe(false);

    // Corrupted JSON is cleaned up safely.
    writeFileSync(file, '{broken');
    expect(consumeProxyHandoff(file, dbKey)).toBeNull();
    expect(existsSync(file)).toBe(false);
  });

  it('changes envHash when any startup-only proxy setting changes', () => {
    const base = {
      path: '/usr/bin',
      captureDir: '/data/proxy',
      captureKey: 'k1',
      configFile: '/data/config.yaml',
      proxyDir: '/data/proxy',
      port: 8317,
      allowLan: false,
    };
    const h0 = computeStartupEnvHash(base);
    expect(computeStartupEnvHash({ ...base })).toBe(h0);
    expect(computeStartupEnvHash({ ...base, path: '/opt/bin' })).not.toBe(h0);
    expect(computeStartupEnvHash({ ...base, captureDir: '/other' })).not.toBe(h0);
    expect(computeStartupEnvHash({ ...base, port: 8318 })).not.toBe(h0);
    expect(computeStartupEnvHash({ ...base, allowLan: true })).not.toBe(h0);
  });
});
