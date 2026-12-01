import { describe, expect, it } from 'vitest';
import { encodeMobilePairing, type MobilePairing } from './mobileCompanion';

const PREFIX = 'spillway1.';

describe('encodeMobilePairing', () => {
  it('encodes a non-ASCII desktop name as UTF-8 JSON in base64url', () => {
    const pairing: MobilePairing = { version: 1, transport: 'tailcat', address: 'tcExample', token: 'a'.repeat(43), name: 'Café-Büro' };
    const code = encodeMobilePairing(pairing);
    expect(code.startsWith(PREFIX)).toBe(true);
    expect(code.slice(PREFIX.length)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(JSON.parse(Buffer.from(code.slice(PREFIX.length), 'base64url').toString('utf8'))).toEqual(pairing);
  });
});
