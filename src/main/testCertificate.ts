import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

const SEQUENCE = 0x30, INTEGER = 0x02, BIT_STRING = 0x03, UTC_TIME = 0x17, VERSION_FIELD = 0xa0;
/** Shorter lengths are the byte itself; nothing here reaches 256 bytes. */
const SHORT_LENGTH_MAX = 0x7f, ONE_BYTE_LENGTH = 0x81;
/** OID 1.2.840.10045.4.3.2, ecdsa-with-SHA256. */
const ECDSA_SHA256 = Buffer.from('06082a8648ce3d040302', 'hex');

function der(tag: number, ...parts: Buffer[]): Buffer {
  const content = Buffer.concat(parts);
  const { length } = content;
  const header = length <= SHORT_LENGTH_MAX ? [tag, length] : [tag, ONE_BYTE_LENGTH, length];
  return Buffer.concat([Buffer.from(header), content]);
}

/** A new self-signed certificate for tests, as mobile/transport/lan.go makes them for the app. */
export function testCertificate() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const algorithm = der(SEQUENCE, ECDSA_SHA256);
  const nobody = der(SEQUENCE);
  const time = (utc: string) => der(UTC_TIME, Buffer.from(utc));
  const unsigned = der(SEQUENCE,
    der(VERSION_FIELD, der(INTEGER, Buffer.from([2]))),
    der(INTEGER, Buffer.from([1]), randomBytes(8)),
    algorithm, nobody, der(SEQUENCE, time('200101000000Z'), time('491231235959Z')), nobody,
    publicKey.export({ format: 'der', type: 'spki' }));
  const raw = der(SEQUENCE, unsigned, algorithm, der(BIT_STRING, Buffer.from([0]), sign('sha256', unsigned, privateKey)));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${raw.toString('base64')}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    pin: createHash('sha256').update(raw).digest('hex'),
  };
}
