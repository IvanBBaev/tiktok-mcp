/** Drain a streamed PUT without collecting the entire chunk. Byte assertions
 * can inspect each block before the producer is free to reuse its buffer.
 */
export async function drainBytes(
  body: unknown,
  inspect?: (part: Uint8Array) => void,
): Promise<number> {
  if (!(body instanceof ReadableStream)) return 0;
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes;
      if (value !== undefined) {
        bytes += value.byteLength;
        inspect?.(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
}
