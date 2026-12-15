import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { hostname } from 'node:os';
import {
  encodeMobilePairing, MOBILE_DESKTOP_NAME_MAX, type MobileLan, type MobilePairingCode, type MobilePhone, type MobileTransport,
} from '@shared/mobileCompanion';
import { getSecrets, saveMobilePhone } from './settingsStore';

const TOKEN_BYTES = 32;
const CODE_TTL_MS = 5 * 60 * 1000;
const BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/;
const hash = (token: string) => createHash('sha256').update(token).digest();
const matches = (candidate: Buffer, hex: string) => {
  const expected = Buffer.from(hex, 'hex');
  return expected.length === candidate.length && timingSafeEqual(candidate, expected);
};
type Invite = MobilePairingCode & {
  tokenHash: string;
  expiresAt: number;
  lanPin?: string;
  confirmation?: { phoneHash: string; saved: Promise<void> };
};

/** This machine's host name label, the name pairing codes give the desktop. */
export function desktopMachineName(): string {
  const [label = ''] = hostname().split('.');
  return Array.from(label.trim()).slice(0, MOBILE_DESKTOP_NAME_MAX).join('');
}

export function createMobilePairing(epoch: string) {
  const invites = new Map<MobileTransport, Invite>();
  const phones = () => getSecrets().mobilePhones ?? [];

  return {
    /** `lan` adds the LAN route the phone tries before `transport`. */
    issue(transport: MobileTransport, address: string, lan?: MobileLan, reuse = false): MobilePairingCode {
      const previous = invites.get(transport);
      if (reuse && previous && previous.expiresAt > Date.now() && previous.lanPin === lan?.pin) return previous;
      const deviceId = randomUUID();
      const token = randomBytes(TOKEN_BYTES).toString('base64url');
      const name = desktopMachineName();
      const code = encodeMobilePairing({ version: 1, token, address, transport, deviceId, name: name || undefined, lan });
      invites.set(transport, { code, deviceId, tokenHash: hash(token).toString('hex'), expiresAt: Date.now() + CODE_TTL_MS, lanPin: lan?.pin });
      return { code, deviceId };
    },
    phones(): MobilePhone[] {
      return phones().map(({ id, pairedAt, transport }) => ({ id, pairedAt, transport }));
    },
    /** Null for the legacy shared key or an unknown phone. */
    pairedAt(phoneId: string | null): number | null {
      return phones().find((phone) => phone.id === phoneId)?.pairedAt ?? null;
    },
    authorize(authorization: string): string | null | false {
      const bearer = BEARER.exec(authorization)?.[1];
      if (!bearer || getSecrets().mobileAccess !== epoch) return false;
      const candidate = hash(bearer);
      if (!getSecrets().mobileLegacyRevoked && timingSafeEqual(candidate, hash(epoch))) return null;
      return phones().find((phone) => matches(candidate, phone.tokenHash))?.id ?? false;
    },
    async confirm(authorization: string, invitation: string): Promise<boolean> {
      const bearer = BEARER.exec(authorization)?.[1];
      if (!bearer || getSecrets().mobileAccess !== epoch) return false;
      const candidate = hash(bearer);
      if (phones().some((phone) => matches(candidate, phone.tokenHash))) return true;
      if (!invitation || bearer === invitation) return false;
      const inviteHash = hash(invitation);
      for (const [transport, invite] of invites) {
        if (invite.expiresAt <= Date.now() || !matches(inviteHash, invite.tokenHash)) continue;
        const phoneHash = candidate.toString('hex');
        invite.confirmation ??= {
          phoneHash,
          saved: saveMobilePhone(epoch, { id: invite.deviceId, tokenHash: phoneHash, pairedAt: Date.now(), transport }),
        };
        if (!matches(candidate, invite.confirmation.phoneHash)) return false;
        try {
          await invite.confirmation.saved;
          if (invites.get(transport) === invite) invites.delete(transport);
          return true;
        } catch (error) {
          invite.confirmation = undefined;
          throw error;
        }
      }
      return false;
    },
  };
}
