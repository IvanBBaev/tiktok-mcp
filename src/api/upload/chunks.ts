import { TikTokError } from '../../core/errors.js';

// ---------------------------------------------------------------------------
// Constants (TIKTOK-API.md § 4.6 — decimal bytes, not KiB/MiB)
// ---------------------------------------------------------------------------

/** Below this, TikTok mandates a single whole-file chunk. */
export const MIN_WHOLE_BYTES = 5_000_000;

/**
 * The chunk size this server declares. Decimal on purpose: it is under the
 * 64 MB ceiling on either reading (64,000,000 < 67,108,864), and it keeps the
 * merged final chunk at most 127,999,999 bytes — under the 128 MB cap on either
 * reading as well.
 */
export const CHUNK_SIZE_BYTES = 64_000_000;

/** Decimal 4 GB. Reject larger files before requesting an upload. */
export const MAX_FILE_BYTES = 4_000_000_000;

/** The default plan uses at most floor(4 GB / 64 MB) = 62 chunks. */
export const MAX_CHUNK_COUNT = 1000;

/** `CHUNK_SIZE_BYTES + (CHUNK_SIZE_BYTES - 1)` — the widest a merge can make it. */
export const MAX_FINAL_CHUNK_BYTES = 127_999_999;

// ---------------------------------------------------------------------------
// The plan (pure)
// ---------------------------------------------------------------------------

/** One PUT: `end` is **inclusive**, matching `Content-Range`'s last byte. */
export interface ChunkRange {
  index: number;
  start: number;
  end: number;
  size: number;
}

export interface ChunkPlan {
  chunkSize: number;
  totalChunkCount: number;
  chunks: ChunkRange[];
}

export function invalid(message: string): TikTokError {
  return new TikTokError({
    kind: 'validation',
    code: 'invalid_params',
    message,
  });
}

/**
 * The `Content-Range` ladder for a file of `fileSize` bytes.
 *
 * PURE — no clock, no filesystem, no network. Vectors V1–V8 in TIKTOK-API.md
 * § 4.6 are the shared test fixture.
 *
 * `chunkSizeOverride` exists for exactly one reason: TikTok's own worked
 * example (V3 — 50,000,123 bytes split at 10,000,000 into 5 chunks) is not
 * reachable from `min(size, CHUNK_SIZE_BYTES)`, which would answer with one
 * chunk. Keeping the example expressible keeps the *formula* under test rather
 * than only this server's choice of constant. Production always omits it, and
 * an override is validated exactly like the computed value.
 */
export function planChunks(fileSize: number, chunkSizeOverride?: number): ChunkPlan {
  if (!Number.isSafeInteger(fileSize) || fileSize <= 0) {
    throw invalid(
      `planChunks: fileSize must be a positive integer, got ${String(fileSize)}`,
    );
  }
  if (fileSize > MAX_FILE_BYTES) {
    throw new TikTokError({
      kind: 'validation',
      code: 'file_too_large',
      message:
        `The file is ${String(fileSize)} bytes; TikTok's maximum is ` +
        `${String(MAX_FILE_BYTES)}. The user must shorten or re-encode the video.`,
    });
  }

  // Below 5 MB the whole-file rule overrides everything, including an override.
  const chunkSize =
    fileSize < MIN_WHOLE_BYTES
      ? fileSize
      : (chunkSizeOverride ?? Math.min(fileSize, CHUNK_SIZE_BYTES));

  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0 || chunkSize > fileSize) {
    throw invalid(
      `planChunks: chunkSize must be a positive integer no larger than the file, ` +
        `got ${String(chunkSize)} for ${String(fileSize)} bytes`,
    );
  }

  // floor-merge: the remainder folds into the final chunk instead of becoming
  // an extra short one, which is what makes V5 (one chunk of 64,000,001 bytes
  // against a declared 64,000,000) correct rather than a bug.
  const totalChunkCount = Math.floor(fileSize / chunkSize);
  if (totalChunkCount < 1 || totalChunkCount > MAX_CHUNK_COUNT) {
    throw invalid(
      `planChunks: ${String(totalChunkCount)} chunks is outside the supported ` +
        `range 1–${String(MAX_CHUNK_COUNT)}`,
    );
  }

  const chunks: ChunkRange[] = [];
  for (let index = 0; index < totalChunkCount; index += 1) {
    const start = index * chunkSize;
    const end = index === totalChunkCount - 1 ? fileSize - 1 : start + chunkSize - 1;
    chunks.push({ index, start, end, size: end - start + 1 });
  }

  const last = chunks[chunks.length - 1];
  if (last === undefined || last.size > MAX_FINAL_CHUNK_BYTES) {
    throw invalid(
      `planChunks: final chunk of ${String(last?.size)} bytes exceeds the ` +
        `${String(MAX_FINAL_CHUNK_BYTES)}-byte cap`,
    );
  }
  return { chunkSize, totalChunkCount, chunks };
}

/** The `/TOTAL` denominator every `Content-Range` in a plan shares. */
export function planFileSize(plan: ChunkPlan): number {
  const last = plan.chunks[plan.chunks.length - 1];
  if (last === undefined) {
    throw invalid('uploadFile: the chunk plan is empty');
  }
  return last.end + 1;
}
