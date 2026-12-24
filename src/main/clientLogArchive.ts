import { hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createZstdDecompress } from 'node:zlib';

export const ARCHIVE_SUFFIX = '.zst';
/** Bytes before an offset that a resumed log must still hold. */
export const CHECKPOINT_ANCHOR_BYTES = 256;
/** The anchor of offset 0, which has no bytes before it. */
export const START_ANCHOR = hash('sha256', '');
/** The archive's skipped bytes differ from its plain predecessor's; nothing has been yielded yet. */
export class PredecessorMismatch extends Error {}

/** Archives resume at decompressed offsets. With `anchor`, the bytes before `offset` must hash to it before anything is yielded. */
export async function* archiveChunks(file: string, offset: number, anchor?: string): AsyncGenerator<Buffer> {
  const input = createReadStream(file);
  const decoded = input.pipe(createZstdDecompress());
  input.on('error', (error) => decoded.destroy(error));
  let tail = Buffer.alloc(0);
  try {
    for await (const chunk of decoded) {
      const buffer = chunk as Buffer;
      const skip = Math.min(offset, buffer.length);
      offset -= skip;
      if (anchor !== undefined) {
        tail = Buffer.concat([tail, buffer.subarray(0, skip)]).subarray(-CHECKPOINT_ANCHOR_BYTES);
        if (offset > 0) continue;
        if (hash('sha256', tail) !== anchor) throw new PredecessorMismatch();
        anchor = undefined;
      }
      if (skip < buffer.length) yield buffer.subarray(skip);
    }
    if (anchor !== undefined) throw new PredecessorMismatch();
  } finally { input.destroy(); decoded.destroy(); }
}

/** Throws PredecessorMismatch unless the archive's bytes before `offset` hash to `anchor`. */
export async function verifyArchivePrefix(file: string, offset: number, anchor: string): Promise<void> {
  const chunks = archiveChunks(file, offset, anchor);
  try { await chunks.next(); } finally { await chunks.return(undefined); }
}
