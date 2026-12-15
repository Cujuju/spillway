import { describe, expect, it, vi } from 'vitest';
import type { MobileLan, MobilePairing } from '@shared/mobileCompanion';
import { createMobilePairing } from './mobilePairing';

vi.mock('./settingsStore', () => ({ getSecrets: () => ({ mobileAccess: 'epoch' }), saveMobilePhone: async () => undefined }));

const PREFIX = 'spillway1.';
const decode = (code: string) => JSON.parse(Buffer.from(code.slice(PREFIX.length), 'base64url').toString('utf8')) as MobilePairing;
const lan: MobileLan = { pin: 'a'.repeat(64), port: 47330, hosts: ['192.168.1.20'] };

describe('createMobilePairing codes', () => {
  it('carries the LAN route beside the fallback transport', () => {
    const pairing = decode(createMobilePairing('epoch').issue('tailcat', 'tcExample', lan).code);
    expect(pairing).toMatchObject({ version: 1, transport: 'tailcat', address: 'tcExample', lan });
    expect(pairing.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('omits the LAN route while the listener is off', () => {
    expect(decode(createMobilePairing('epoch').issue('tailscale', 'https://desk.tail.ts.net').code)).not.toHaveProperty('lan');
  });

  it('reuses a live code only while its LAN certificate is current', () => {
    const access = createMobilePairing('epoch');
    const first = access.issue('simulator', 'http://127.0.0.1:1', lan, true);
    expect(access.issue('simulator', 'http://127.0.0.1:1', lan, true).code).toBe(first.code);
    const rotated = access.issue('simulator', 'http://127.0.0.1:1', { ...lan, pin: 'b'.repeat(64) }, true);
    expect(decode(rotated.code).lan?.pin).toBe('b'.repeat(64));
  });
});
