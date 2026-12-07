/** Schema-free protobuf wire reader for blobs whose field numbers are known; malformed input throws. */
export type WireFields = ReadonlyMap<number, readonly (number | Buffer)[]>;

const WIRE_VARINT = 0, WIRE_FIXED64 = 1, WIRE_BYTES = 2, WIRE_FIXED32 = 5;
const FIXED64_BYTES = 8, FIXED32_BYTES = 4;
const VARINT_PAYLOAD_BITS = 7, VARINT_MORE = 0x80, VARINT_PAYLOAD = 0x7f, TAG_TYPE_BITS = 3, TAG_TYPE_MASK = 0b111;
const NANOS_PER_MS = 1_000_000, MS_PER_SECOND = 1000;
/** Timestamp and Duration (google.protobuf): 1 = seconds, 2 = nanos. */
const TIME_SECONDS = 1, TIME_NANOS = 2;

function varint(buf: Buffer, at: number): [number, number] {
  let value = 0, scale = 1, i = at;
  for (;;) {
    if (i >= buf.length) throw new RangeError('truncated varint');
    const byte = buf[i++]!;
    value += (byte & VARINT_PAYLOAD) * scale;
    if (!(byte & VARINT_MORE)) break;
    scale *= 2 ** VARINT_PAYLOAD_BITS;
  }
  if (!Number.isSafeInteger(value)) throw new RangeError('varint exceeds a safe integer');
  return [value, i];
}

/** Every field's values in wire order; varints as numbers, length-delimited and fixed fields as raw bytes. */
export function readFields(buf: Buffer): WireFields {
  const fields = new Map<number, (number | Buffer)[]>();
  let i = 0;
  while (i < buf.length) {
    const [tag, next] = varint(buf, i);
    const field = Math.floor(tag / 2 ** TAG_TYPE_BITS), wire = tag & TAG_TYPE_MASK;
    if (field === 0) throw new RangeError('field number 0');
    let value: number | Buffer;
    i = next;
    if (wire === WIRE_VARINT) [value, i] = varint(buf, i);
    else {
      let size: number;
      if (wire === WIRE_BYTES) [size, i] = varint(buf, i);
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
export const wireUint = (fields: WireFields, field: number): number | null => { const v = first(fields, field); return typeof v === 'number' ? v : null; };
export const wireBytes = (fields: WireFields, field: number): Buffer | null => { const v = first(fields, field); return Buffer.isBuffer(v) ? v : null; };
export const wireString = (fields: WireFields, field: number): string | null => wireBytes(fields, field)?.toString('utf8') || null;
export const wireMessage = (fields: WireFields, field: number): WireFields | null => { const b = wireBytes(fields, field); return b ? readFields(b) : null; };

/** A Timestamp or Duration field as milliseconds; null when absent. */
export function wireTimeMs(fields: WireFields, field: number): number | null {
  const time = wireMessage(fields, field);
  if (!time) return null;
  const seconds = wireUint(time, TIME_SECONDS) ?? 0, nanos = wireUint(time, TIME_NANOS) ?? 0;
  return seconds * MS_PER_SECOND + nanos / NANOS_PER_MS;
}
