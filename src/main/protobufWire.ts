/**
 * Schema-free protobuf wire reader for blobs whose field numbers are known; malformed input throws. Unsafe varints (negative
 * int64) stay exact bigints that typed readers treat as absent.
 */
export type WireValue = number | bigint | Buffer;
export type WireFields = ReadonlyMap<number, readonly WireValue[]>;

const WIRE_VARINT = 0, WIRE_FIXED64 = 1, WIRE_BYTES = 2, WIRE_FIXED32 = 5;
const FIXED64_BYTES = 8, FIXED32_BYTES = 4;
/** A varint encodes at most 64 bits: ceil(64 / 7) bytes. */
const MAX_VARINT_BYTES = 10;
const VARINT_PAYLOAD_BITS = 7, VARINT_MORE = 0x80, VARINT_PAYLOAD = 0x7f, TAG_TYPE_BITS = 3, TAG_TYPE_MASK = 0b111;
const NANOS_PER_MS = 1_000_000, MS_PER_SECOND = 1000;
/** Timestamp and Duration (google.protobuf): 1 = seconds, 2 = nanos. */
const TIME_SECONDS = 1, TIME_NANOS = 2;

/** The varint at `at` and the offset after it; a value past the safe-integer range is decoded again as an exact bigint. */
function varint(buf: Buffer, at: number): [number | bigint, number] {
  let value = 0, scale = 1, i = at;
  for (;;) {
    if (i >= buf.length) throw new RangeError('truncated varint');
    if (i - at === MAX_VARINT_BYTES) throw new RangeError('varint longer than 10 bytes');
    const byte = buf[i++]!;
    value += (byte & VARINT_PAYLOAD) * scale;
    if (!(byte & VARINT_MORE)) break;
    scale *= 2 ** VARINT_PAYLOAD_BITS;
  }
  // Partial sums below 2^53 are exact and rounding is monotonic, so a safe result is exact and an unsafe value never reads as safe.
  if (Number.isSafeInteger(value)) return [value, i];
  let exact = 0n;
  for (let k = i - 1; k >= at; k--) exact = (exact << BigInt(VARINT_PAYLOAD_BITS)) | BigInt(buf[k]! & VARINT_PAYLOAD);
  return [exact, i];
}

/** A tag or length: a value past the safe-integer range can't index the buffer, so the blob is malformed. */
function sizeVarint(buf: Buffer, at: number): [number, number] {
  const [value, next] = varint(buf, at);
  if (typeof value !== 'number') throw new RangeError('tag or length exceeds a safe integer');
  return [value, next];
}

/** Every field's values in wire order; varints as numbers (bigints past the safe range), length-delimited and fixed fields as raw bytes. */
export function readFields(buf: Buffer): WireFields {
  const fields = new Map<number, WireValue[]>();
  let i = 0;
  while (i < buf.length) {
    const [tag, next] = sizeVarint(buf, i);
    const field = Math.floor(tag / 2 ** TAG_TYPE_BITS), wire = tag & TAG_TYPE_MASK;
    if (field === 0) throw new RangeError('field number 0');
    let value: WireValue;
    i = next;
    if (wire === WIRE_VARINT) [value, i] = varint(buf, i);
    else {
      let size: number;
      if (wire === WIRE_BYTES) [size, i] = sizeVarint(buf, i);
      else if (wire === WIRE_FIXED64) size = FIXED64_BYTES;
      else if (wire === WIRE_FIXED32) size = FIXED32_BYTES;
      else throw new RangeError(`unsupported wire type ${wire}`);
      if (i + size > buf.length) throw new RangeError('truncated field');
      value = buf.subarray(i, i + size);
      i += size;
    }
    const list = fields.get(field);
    if (list) list.push(value); else fields.set(field, [value]);
  }
  return fields;
}

const first = (fields: WireFields, field: number) => fields.get(field)?.[0];
/** A varint field as a number; null when absent, not a varint, or past the safe-integer range (never an inexact value). */
export const wireUint = (fields: WireFields, field: number): number | null => { const v = first(fields, field); return typeof v === 'number' ? v : null; };
export const wireBytes = (fields: WireFields, field: number): Buffer | null => { const v = first(fields, field); return Buffer.isBuffer(v) ? v : null; };
export const wireString = (fields: WireFields, field: number): string | null => wireBytes(fields, field)?.toString('utf8') || null;
export const wireMessage = (fields: WireFields, field: number): WireFields | null => { const b = wireBytes(fields, field); return b ? readFields(b) : null; };

/** A Timestamp or Duration field as milliseconds; null when absent, or when seconds or nanos is present but unreadable (negative). */
export function wireTimeMs(fields: WireFields, field: number): number | null {
  const time = wireMessage(fields, field);
  if (!time) return null;
  const seconds = wireUint(time, TIME_SECONDS), nanos = wireUint(time, TIME_NANOS);
  if ((seconds === null && time.has(TIME_SECONDS)) || (nanos === null && time.has(TIME_NANOS))) return null;
  return (seconds ?? 0) * MS_PER_SECOND + (nanos ?? 0) / NANOS_PER_MS;
}
