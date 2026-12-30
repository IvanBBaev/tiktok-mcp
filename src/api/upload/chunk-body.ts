import type { FileHandle } from 'node:fs/promises';

import type { ChunkRange } from './chunks.js';

/** Bytes read per pull — bounds memory whatever the chunk size. */
const SLICE_BYTES = 1024 * 1024;

/**
 * A fresh `ReadableStream` over one byte range. Never buffers the chunk.
 *
 * Positional reads, not `handle.createReadStream`: a destroyed or cancelled
 * FileHandle stream closes the handle even with `autoClose: false`, which
 * would break every retry after it, and each such stream leaves a listener on
 * the handle. Cancelling this stream only stops the reads.
 */
export function chunkBody(
  handle: FileHandle,
  chunk: ChunkRange,
): {
  body: ReadableStream<Uint8Array>;
  complete: () => boolean;
} {
  let position = chunk.start;
  const end = chunk.end + 1;
  let complete = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const length = Math.min(SLICE_BYTES, end - position);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      // Truncated under us: fail the body; `uploadFile`'s re-stat names the cause.
      if (bytesRead === 0) throw new Error('the media file ended before the chunk did');
      position += bytesRead;
      controller.enqueue(buffer.subarray(0, bytesRead));
      if (position === end) {
        // Every byte was made available to the transport. This does not
        // prove delivery, but a later file change cannot rule it out.
        complete = true;
        controller.close();
      }
    },
  });
  return { body, complete: () => complete };
}
