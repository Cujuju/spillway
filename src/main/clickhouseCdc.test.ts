import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { CDC_MAX_BYTES, CDC_MIN_BYTES, FastCdcChunker, chunkBytes } from './clickhouseCdc';
import { cdcPieceSequence, rawPieceSequence } from './clickhouseWire';

it('streams FastCDC identically to one-shot chunking regardless of slice boundaries', () => {
  const payload = randomBytes(200 * 1024);
  const expected = chunkBytes(payload);
  expect(Buffer.concat(expected).equals(payload)).toBe(true);
  for (let i = 0; i < expected.length - 1; i++) {
    expect(expected[i]!.length).toBeGreaterThanOrEqual(CDC_MIN_BYTES);
    expect(expected[i]!.length).toBeLessThanOrEqual(CDC_MAX_BYTES);
  }
  for (const sliceSize of [1, 37, 4096, 65536]) {
    const streamed: Buffer[] = [];
    const chunker = new FastCdcChunker();
    for (let i = 0; i < payload.length; i += sliceSize) {
      chunker.push(payload.subarray(i, i + sliceSize), (c) => streamed.push(c));
    }
    chunker.finish((c) => streamed.push(c));
    expect(streamed.map((b) => b.length)).toEqual(expected.map((b) => b.length));
    expect(Buffer.concat(streamed).equals(payload)).toBe(true);
  }
});

it('keeps streamed chunks intact when the caller reuses its input buffer', () => {
  const input = Buffer.alloc(CDC_MAX_BYTES + CDC_MIN_BYTES, 0x5a);
  const expected = Buffer.from(input);
  const chunks: Buffer[] = [];
  const chunker = new FastCdcChunker();
  chunker.push(input, (chunk) => chunks.push(chunk));
  input.fill(0);
  chunker.finish((chunk) => chunks.push(chunk));
  expect(Buffer.concat(chunks).equals(expected)).toBe(true);
});

it('reserves a bit-62 namespace for CDC chunks disjoint from v3 and v4 piece IDs', () => {
  const cdcBit = 1n << 62n;
  expect(cdcPieceSequence(1)).toBe(cdcBit | 1n);
  expect(cdcPieceSequence(1)).not.toBe(rawPieceSequence(1));
  expect((cdcPieceSequence(1) & (1n << 63n))).toBe(0n);
  for (const bad of [0n, -1n, cdcBit, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => cdcPieceSequence(bad)).toThrow('Invalid local ClickHouse CDC chunk ID');
  }
});
