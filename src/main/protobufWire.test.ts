import { describe, expect, it } from 'vitest';
import { readFields, wireString, wireTimeMs, wireUint } from './protobufWire';

const hex = (s: string) => Buffer.from(s.replaceAll(' ', ''), 'hex');
/** Base-128 varint encoding of a non-negative value. */
function varint(value: bigint): string {
  let out = '';
  do {
    const low = Number(value & 0x7fn);
    value >>= 7n;
    out += (value ? low | 0x80 : low).toString(16).padStart(2, '0');
  } while (value);
  return out;
}
/** A field's tag for a wire type. */
const tag = (field: number, wire: number) => varint(BigInt(field * 8 + wire));
const UINT64_MAX = 2n ** 64n - 1n;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

describe('protobuf wire reader', () => {
  it('reads safe varints exactly, up to MAX_SAFE_INTEGER', () => {
    const fields = readFields(hex(`${tag(1, 0)}${varint(150n)} ${tag(2, 0)}${varint(MAX_SAFE)}`));
    expect(wireUint(fields, 1)).toBe(150);
    expect(wireUint(fields, 2)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('keeps oversized varints as exact bigints that typed reads treat as absent', () => {
    const fields = readFields(hex(`${tag(1, 0)}${varint(MAX_SAFE + 1n)} ${tag(2, 0)}${varint(UINT64_MAX)} ${tag(3, 0)}${varint(UINT64_MAX - 1n)}`));
    expect(fields.get(1)).toEqual([MAX_SAFE + 1n]);
    expect(fields.get(2)).toEqual([UINT64_MAX]); // -1 as int32 or int64
    expect(fields.get(3)).toEqual([UINT64_MAX - 1n]); // -2
    expect(wireUint(fields, 1)).toBeNull();
    expect(wireUint(fields, 2)).toBeNull();
  });

  it('reads the fields around a negative int64 unchanged', () => {
    expect(varint(UINT64_MAX)).toBe('ffffffffffffffffff01');
    const fields = readFields(hex(`${tag(1, 0)}${varint(150n)} ${tag(2, 0)}ffffffffffffffffff01 ${tag(3, 2)}02 6162`));
    expect(wireUint(fields, 1)).toBe(150);
    expect(wireString(fields, 3)).toBe('ab');
  });

  it('rejects malformed input', () => {
    expect(() => readFields(hex(`${tag(1, 0)}ffffffffffffffffffff01`))).toThrow('longer than 10 bytes');
    expect(() => readFields(hex(`${tag(1, 0)}ff`))).toThrow('truncated varint');
    expect(() => readFields(hex(`${tag(1, 2)}05 ab`))).toThrow('truncated field');
    expect(() => readFields(hex(`${tag(1, 2)}${varint(2n ** 60n)} ab`))).toThrow('safe integer');
    expect(() => readFields(hex('00 01'))).toThrow('field number 0');
    expect(() => readFields(hex(tag(1, 3)))).toThrow('unsupported wire type 3');
  });

  it('reads a Timestamp as milliseconds, and as null when its seconds are negative', () => {
    const timestamp = (body: string) => readFields(hex(`${tag(1, 2)}${varint(BigInt(body.length / 2))}${body}`));
    expect(wireTimeMs(timestamp(`${tag(1, 0)}${varint(1_795_634_857n)} ${tag(2, 0)}${varint(500_000_000n)}`.replaceAll(' ', '')), 1)).toBe(1_795_634_857_500);
    expect(wireTimeMs(timestamp(`${tag(1, 0)}${varint(UINT64_MAX)}${tag(2, 0)}${varint(1n)}`), 1)).toBeNull();
  });
});
