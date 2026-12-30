/**
 * FILE_UPLOAD: the chunk planner, the media-root gate and the chunk transfer
 * (CONTRACTS.md § `api/upload.ts`, TIKTOK-API.md §§ 4.6–4.8, CC-D1–D9, CC-A3,
 * CC-G4).
 *
 * Three responsibilities, deliberately separable:
 *
 * - {@link planChunks} is **pure**. It turns a byte count into the exact
 *   `Content-Range` ladder TikTok expects, in decimal megabytes (TikTok's own
 *   worked example uses 10,000,000, not 10 MiB — SYNTHESIS § 2.4). The rule
 *   that trips everyone is the floor-merge: `total_chunk_count` is
 *   `floor(size / chunk_size)`, so the *final* chunk absorbs the remainder and
 *   may legally be larger than the declared `chunk_size`.
 * - {@link resolveMediaFile} / {@link verifyMediaFile} are the CC-D8 confinement
 *   and the CC-D3/CC-D4 re-stat. They live here rather than in the tool layer
 *   because both publish tools that can read a local file would otherwise carry
 *   a copy, and a divergent copy of a containment check is a vulnerability.
 * - {@link uploadFile} moves the bytes. It streams each chunk straight off the
 *   disk, so a 128 MB final chunk never becomes a 128 MB buffer, and it owns
 *   the per-chunk retry loop itself: `core/http`'s `putChunk` cannot replay a
 *   stream, so the byte range — which is what makes a re-PUT safe (CC-D6) — is
 *   re-read here and handed to a fresh call.
 *
 * The credential rule is inherited, not re-implemented: a chunk PUT carries no
 * `Authorization` header at all, because the `upload_token` inside the URL is
 * the credential (TIKTOK-API § 4.7). One consequence is worth stating out loud:
 * a long upload survives access-token expiry (CC-A3), so nothing here refreshes
 * anything mid-transfer.
 *
 * Layering: `core ← api ← mcp ← tools`. This file may import from `core` only
 * (plus the shared api context).
 */

import type { BigIntStats } from 'node:fs';
import { open, realpath, stat, type FileHandle } from 'node:fs/promises';
import { isAbsolute, relative, resolve as resolvePath } from 'node:path';

import { displayPath } from '../core/config.js';
import { isTikTokError, TikTokError } from '../core/errors.js';
import { assertAllowedUrl, chunkRetryWait, putChunk, sleepUntil } from '../core/http.js';
import type { ApiContext } from './context.js';
import { chunkBody } from './upload/chunk-body.js';
import { chunkReporter, type ChunkObserver } from './upload/progress.js';
import {
  AMBIGUOUS,
  MODIFIED,
  assertIntactAtCompletion,
  closeUpload,
  fileProblem,
} from './upload/descriptor.js';

import {
  type ChunkRange,
  type ChunkPlan,
  MAX_FILE_BYTES,
  invalid,
  planFileSize,
} from './upload/chunks.js';

export {
  type ChunkRange,
  type ChunkPlan,
  MIN_WHOLE_BYTES,
  CHUNK_SIZE_BYTES,
  MAX_FILE_BYTES,
  MAX_CHUNK_COUNT,
  MAX_FINAL_CHUNK_BYTES,
  planChunks,
} from './upload/chunks.js';

// ---------------------------------------------------------------------------
// Media root confinement (CC-D8) and the apply-time re-stat (CC-D3/CC-D4)
// ---------------------------------------------------------------------------

/**
 * A resolved local file, plus the identity a later apply must still find.
 *
 * `(size, mtimeMs, dev, ino)` is the four-tuple SECURITY.md pins: size alone
 * misses a same-length edit, and mtime alone misses a swap that preserved it.
 *
 * `dev` and `ino` are `bigint` because a `number` cannot hold them exactly:
 * NTFS file IDs carry a sequence number in their top 16 bits and routinely sit
 * above `Number.MAX_SAFE_INTEGER`, where neighbouring IDs round to the same
 * double — two different files would compare as the same inode on win32.
 */
export interface MediaFile {
  /** Canonical absolute path — symlinks already resolved. */
  path: string;
  size: number;
  mtimeMs: number;
  dev: bigint;
  ino: bigint;
}

const NS_PER_S = 1_000_000_000n;

/**
 * The identity four-tuple of a `bigint` stat. `mtimeMs` is rebuilt from the
 * exact nanoseconds with the formula Node itself uses for a `number` stat
 * (`sec * 1e3 + nsec / 1e6`), so it is the very double a plain `stat` reports.
 */
function identityOf(stats: BigIntStats): FileIdentity {
  return {
    size: Number(stats.size),
    mtimeMs:
      Number(stats.mtimeNs / NS_PER_S) * 1e3 + Number(stats.mtimeNs % NS_PER_S) / 1e6,
    dev: stats.dev,
    ino: stats.ino,
  };
}

const MEDIA_ROOT_UNSET =
  'source "file" is disabled: the operator has not set TT_MEDIA_ROOT (the only ' +
  'directory this server may read media from). Ask the user to set TT_MEDIA_ROOT ' +
  'in the server configuration and restart, or host the media on a verified URL ' +
  'and use source "url".';

function notFound(path: string, root: string): TikTokError {
  return new TikTokError({
    kind: 'validation',
    code: 'file_not_found',
    message:
      `file_path ${displayPath(path)} does not exist or is not a regular file. Ask the user ` +
      `for the correct path under ${displayPath(root)}.`,
  });
}

/**
 * Resolve `filePath` to a real file inside `mediaRoot`, or reject locally.
 *
 * Order matters, and every step of it is a documented rule:
 *
 * 1. No root configured ⇒ fail closed (CC-D8). There is deliberately no CWD
 *    fallback: under an agent the working directory is attacker-influenced.
 * 2. A relative path resolves against the **root**, never the CWD.
 * 3. Both sides go through `realpath`, so a symlink that points out of the root
 *    is caught by the containment check rather than followed.
 * 4. Containment is `path.relative`, not `startsWith` — `/media` must not match
 *    `/media-evil`. On win32 `path.relative` already compares case-insensitively.
 * 5. Directories and device files fail the `isFile` test; empty and oversized
 *    files fail their own checks, so no init is ever spent on them (CC-D1).
 */
export async function resolveMediaFile(
  filePath: string,
  mediaRoot: string | undefined,
): Promise<MediaFile> {
  if (mediaRoot === undefined || mediaRoot === '') {
    throw new TikTokError({
      kind: 'config',
      code: 'media_root_not_configured',
      message: MEDIA_ROOT_UNSET,
    });
  }

  let root: string;
  try {
    root = await realpath(mediaRoot);
  } catch (cause) {
    throw new TikTokError({
      kind: 'config',
      code: 'media_root_not_configured',
      message:
        `TT_MEDIA_ROOT is set to ${displayPath(mediaRoot)}, which does not exist or cannot be ` +
        'read. Ask the operator to point it at an existing, readable directory.',
      cause,
    });
  }

  const candidate = isAbsolute(filePath) ? filePath : resolvePath(root, filePath);

  let real: string;
  try {
    real = await realpath(candidate);
  } catch (cause) {
    // A dangling symlink and a missing file are the same answer to the caller;
    // neither reveals whether something else exists at that path.
    throw new TikTokError({
      kind: 'validation',
      code: 'file_not_found',
      message:
        `file_path ${displayPath(candidate)} does not exist or is not a regular file. Ask the ` +
        `user for the correct path under ${displayPath(mediaRoot)}.`,
      cause,
    });
  }

  const rel = relative(root, real);
  if (rel === '' || rel === '..' || rel.startsWith(`..${'/'}`) || isAbsolute(rel)) {
    throw outsideRoot(real, mediaRoot);
  }
  // `path.relative` uses the platform separator; check the win32 one too so a
  // POSIX-hosted test of a Windows-shaped path cannot pass by accident.
  if (rel.startsWith('..\\')) throw outsideRoot(real, mediaRoot);

  // The file can vanish between `realpath` and `stat`; that is the same
  // answer as never having existed, not a raw errno.
  const stats = await stat(real, { bigint: true }).catch(() => undefined);
  if (stats === undefined || !stats.isFile()) throw notFound(real, mediaRoot);
  const identity = identityOf(stats);
  if (identity.size === 0) {
    throw new TikTokError({
      kind: 'validation',
      code: 'file_empty',
      message:
        `file_path ${displayPath(real)} is an empty file (0 bytes). Ask the user for the ` +
        `correct path under ${displayPath(mediaRoot)}.`,
    });
  }
  if (identity.size > MAX_FILE_BYTES) {
    throw new TikTokError({
      kind: 'validation',
      code: 'file_too_large',
      message:
        `The file is ${String(identity.size)} bytes; TikTok's maximum is ` +
        `${String(MAX_FILE_BYTES)}. The user must shorten or re-encode the video.`,
    });
  }

  return { path: real, ...identity };
}

function outsideRoot(resolved: string, root: string): TikTokError {
  return new TikTokError({
    kind: 'validation',
    code: 'file_outside_media_root',
    message:
      `file_path resolves to ${displayPath(resolved)}, which is outside the configured media ` +
      `root ${displayPath(root)}. This server only reads media inside that directory ` +
      '(operator policy). Ask the user to move the file there or to change ' +
      'TT_MEDIA_ROOT. Do not attempt alternative paths.',
  });
}

/**
 * Re-run the whole resolution at apply time and insist on the same file.
 *
 * The preview the human approved described *these* bytes, and the chunk plan
 * was computed from this size; a file that changed underneath makes both stale
 * (CC-D3), and a file that vanished makes them meaningless (CC-D4). Re-resolving
 * — rather than re-stat-ing the recorded path — also re-runs containment, so a
 * symlink swapped to point outside the root between plan and apply is caught.
 */
export async function verifyMediaFile(
  previous: MediaFile,
  mediaRoot: string | undefined,
): Promise<MediaFile> {
  const current = await resolveMediaFile(previous.path, mediaRoot);
  const same =
    current.path === previous.path &&
    current.size === previous.size &&
    current.mtimeMs === previous.mtimeMs &&
    current.dev === previous.dev &&
    current.ino === previous.ino;
  if (!same) throw fileChanged(previous.path);
  return current;
}

function fileChanged(path: string, cause?: unknown): TikTokError {
  return new TikTokError({
    kind: 'policy',
    code: 'plan_mismatch',
    message:
      `The file changed since plan: ${displayPath(path)} no longer matches the ` +
      'size, modification time and identity captured when the preview was ' +
      'generated. Generate a fresh preview and apply again.',
    ...(cause === undefined ? {} : { cause }),
  });
}

/** What a file is pinned by: the fields {@link verifyMediaFile} compares. */
export type FileIdentity = Pick<MediaFile, 'size' | 'mtimeMs' | 'dev' | 'ino'>;

/**
 * Open the media file once for the whole transfer. Every chunk — and every
 * retry — reads from this descriptor, so a file renamed or replaced at the
 * path mid-upload cannot splice another file's bytes into the post; the
 * descriptor keeps reading the inode that was verified. The size must equal
 * the plan's total and, when given, the identity must equal the verified one.
 */
async function pinFile(
  filePath: string,
  total: number,
  identity: FileIdentity | undefined,
  log: ApiContext['log'],
): Promise<{ handle: FileHandle; pinned: BigIntStats }> {
  let handle: FileHandle;
  try {
    handle = await open(filePath, 'r');
  } catch (cause) {
    throw fileChanged(filePath, cause);
  }
  try {
    const pinned = await handle.stat({ bigint: true });
    const held = identityOf(pinned);
    const same =
      held.size === total &&
      (identity === undefined ||
        (held.size === identity.size &&
          held.mtimeMs === identity.mtimeMs &&
          held.dev === identity.dev &&
          held.ino === identity.ino));
    if (!same) throw fileChanged(filePath);
    return { handle, pinned };
  } catch (error) {
    await closeUpload(handle, log);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// The transfer (TIKTOK-API.md §§ 4.7–4.8)
// ---------------------------------------------------------------------------

/**
 * Extension → MIME. No document prescribes this map, so it is a choice:
 * mislabelling a container is harmless because TikTok validates by content and
 * reports a mismatch asynchronously as `fail_reason: file_format_check_failed`
 * (CC-D9), whereas refusing an unknown extension locally would invent an error
 * code the § 3.0 catalog does not have.
 */
const DEFAULT_CONTENT_TYPE = 'video/mp4';

/**
 * A `Map`, not an object literal, and that is not a style choice: the lookup key
 * is a user-controlled file extension, and an object literal inherits from
 * `Object.prototype`, so `clip.constructor` would resolve to a *function* and
 * sail straight past the `??` fallback into the `Content-Type` header. A `Map`
 * has no prototype chain to walk.
 */
const MIME_BY_EXTENSION: ReadonlyMap<string, string> = new Map([
  ['mp4', 'video/mp4'],
  ['m4v', 'video/mp4'],
  ['mov', 'video/quicktime'],
  ['qt', 'video/quicktime'],
  ['webm', 'video/webm'],
]);

export function contentTypeFor(filePath: string): string {
  const dot = filePath.lastIndexOf('.');
  const ext = dot === -1 ? '' : filePath.slice(dot + 1).toLowerCase();
  return MIME_BY_EXTENSION.get(ext) ?? DEFAULT_CONTENT_TYPE;
}

function interrupted(
  chunk: ChunkRange,
  total: number,
  detail: string,
  remediation: string,
  cause?: unknown,
): TikTokError {
  return new TikTokError({
    kind: 'network',
    code: 'upload_interrupted',
    message:
      `Upload failed at chunk ${String(chunk.index + 1)}/${String(total)} ` +
      `(bytes ${String(chunk.start)}-${String(chunk.end)}): ${detail}`,
    remediation,
    ...(cause === undefined ? {} : { cause }),
  });
}

/** The transport failures after which a PUT's bytes may have arrived unanswered. */
const LOST_RESPONSE: ReadonlySet<string> = new Set(['network_error', 'timeout']);

/**
 * The final chunk may have completed the upload without TikTok saying so
 * (CC-G4): the outcome is unknown, not failed.
 */
function lostFinal(
  chunk: ChunkRange,
  chunkCount: number,
  detail: string,
  cause?: unknown,
): TikTokError {
  return new TikTokError({
    kind: 'network',
    code: 'network_ambiguous',
    message:
      `The final chunk ${String(chunk.index + 1)}/${String(chunkCount)} ` +
      `(bytes ${String(chunk.start)}-${String(chunk.end)}) may have reached TikTok, ` +
      `but no answer confirmed it (${detail}). The upload may have completed.`,
    remediation: AMBIGUOUS,
    ...(cause === undefined ? {} : { cause }),
  });
}

/** The recovery every terminal upload failure shares: a new attempt, not a resume. */
const REPLAN =
  'The upload cannot be resumed and this attempt must not be re-initialized ' +
  'automatically. Check the publish status for this publish_id; if the user still ' +
  'wants the post, generate a fresh preview and apply again — that creates a NEW ' +
  'publish attempt.';

export interface UploadFileOptions {
  /** Canonical path from {@link resolveMediaFile} — this function does not confine. */
  filePath: string;
  plan: ChunkPlan;
  /** From the init. Opaque, carries the `upload_token`; never logged or returned. */
  uploadUrl: string;
  /** Overrides {@link contentTypeFor}. */
  contentType?: string;
  signal?: AbortSignal;
  /**
   * Fired after TikTok accepts chunk `chunkIndex` (0-based), so `+1` are done.
   * A `416` resync can move it backwards — to `-1` when TikTok holds nothing.
   */
  onProgress?: ChunkObserver;
  /** Jitter source. Test seam. */
  random?: () => number;
  /**
   * The identity {@link verifyMediaFile} just confirmed. When given, the
   * descriptor the transfer reads from must be that same file.
   */
  identity?: FileIdentity;
}

/**
 * PUT every chunk of the plan, sequentially, until TikTok answers `201`.
 *
 * Retry ownership is the subtle part. `core/http`'s `putChunk` retries a 5xx by
 * itself only when it was handed a replayable `Uint8Array`; a stream forces a
 * single attempt, because re-sending a half-consumed stream would put a
 * truncated range on the wire. Streaming is not negotiable here — the final
 * chunk can reach 128 MB — so the loop lives on this side: a retry re-reads the
 * same offsets of the pinned descriptor (`pinFile`) and sends a byte-identical
 * `Content-Range`, which is exactly what makes a re-PUT safe (CC-D6).
 *
 * Status handling follows § 4.8: `206` continues, `201` completes, `416` resyncs
 * from the reported progress, and every other 4xx is terminal on this URL —
 * notably `403` (the one-hour URL expired), which must never trigger an
 * automatic re-init, because that would spend the publish budget and orphan a
 * pending post (CC-D5).
 */
export async function uploadFile(
  ctx: ApiContext,
  opts: UploadFileOptions,
): Promise<void> {
  assertAllowedUrl(opts.uploadUrl, 'upload');

  const total = planFileSize(opts.plan);
  const chunkCount = opts.plan.totalChunkCount;
  const contentType = opts.contentType ?? contentTypeFor(opts.filePath);
  const random = opts.random ?? Math.random;
  const attempts = 1 + Math.max(0, ctx.settings.chunkRetries);
  const log = ctx.log.child({ total_chunks: chunkCount });
  const progress = chunkReporter(opts, chunkCount, log);

  const { handle, pinned } = await pinFile(opts.filePath, total, opts.identity, log);
  // A range correction may rewind several chunks after the last PUT lost
  // its reply. A later interruption cannot settle that earlier outcome.
  let unansweredFinal: ChunkRange | undefined;
  try {
    let index = 0;
    // A 416 moves the cursor wherever TikTok says progress actually is, including
    // backwards. That is legitimate, but it is also the one way this loop can fail
    // to terminate: a server that keeps re-reporting the same progress would have
    // us re-send the same chunks forever. Limit moves to another range.
    // A terminal receipt needs no more PUTs, so interpret it even after
    // the last permitted resync.
    const resyncBudget = chunkCount;
    let resyncs = 0;
    while (index < chunkCount) {
      opts.signal?.throwIfAborted();

      const chunk = opts.plan.chunks[index];
      if (chunk === undefined) {
        throw invalid(`uploadFile: chunk ${String(index)} is missing from the plan`);
      }
      const issue = await fileProblem(handle, pinned);
      if (issue !== undefined) throw interrupted(chunk, chunkCount, issue, REPLAN);
      const contentRange = `bytes ${String(chunk.start)}-${String(chunk.end)}/${String(total)}`;

      const final = index === chunkCount - 1;
      const trace = { lostResponse: false, attempts: 0 };
      let result;
      try {
        result = await putChunkWithRetries(ctx, {
          trace,
          chunk,
          chunkCount,
          contentRange,
          contentType,
          attempts,
          random,
          handle,
          pinned,
          uploadUrl: opts.uploadUrl,
          ...(opts.signal === undefined ? {} : { signal: opts.signal }),
        });
      } catch (cause) {
        if (!isTikTokError(cause)) throw cause; // an abort unwinds verbatim (CC-G4)
        // An earlier attempt at the final chunk that lost its answer may have
        // completed the upload, whatever the attempts after it ran into.
        if (final && trace.lostResponse) {
          throw lostFinal(chunk, chunkCount, cause.message, cause);
        }
        // A file cut short under a chunk fails as a transport error; name the cause.
        const problem = await fileProblem(handle, pinned);
        if (problem === MODIFIED) {
          throw interrupted(chunk, chunkCount, problem, REPLAN, cause);
        }
        if (final && LOST_RESPONSE.has(cause.code)) {
          // The final chunk is the one whose arrival completes the upload, and
          // TikTok posts what it completes. A connection that failed or timed
          // out may have delivered every byte and lost only the 201, so this
          // is not "nothing was posted" — reporting it as such invites the
          // second post the duplicate guard exists to stop (CC-G4).
          throw lostFinal(chunk, chunkCount, cause.message, cause);
        }
        throw interrupted(
          chunk,
          chunkCount,
          problem ?? `${String(trace.attempts)} attempt(s) failed — ${cause.message}`,
          REPLAN,
          cause,
        );
      }

      if (final && trace.lostResponse) unansweredFinal = chunk;
      if (result.status === 201) {
        if (index < chunkCount - 1) {
          // Not the documented sequence, but TikTok says the transfer is done and
          // a further PUT would be a write against a closed upload.
          log.warn('upload complete before the last chunk', {
            chunk_index: chunk.index,
            total_chunks: chunkCount,
          });
        }
        await assertIntactAtCompletion(handle, pinned, chunk, chunkCount);
        progress(chunk.index);
        return;
      }

      if (result.status === 206) {
        progress(chunk.index);
        index += 1;
        continue;
      }

      if (result.status === 416) {
        index = resyncIndex(opts.plan, chunk, chunkCount, result.uploadedBytes, log);
        if (index === chunkCount) {
          // TikTok already holds every byte of the final chunk: its 201 was the
          // response lost to the retry that drew this 416. The progress it reports
          // is the completion the 201 would have signalled.
          await assertIntactAtCompletion(handle, pinned, chunk, chunkCount);
          progress(index - 1);
          return;
        }
        resyncs += 1;
        if (resyncs > resyncBudget) {
          throw interrupted(
            chunk,
            chunkCount,
            `HTTP 416 — TikTok rejected the byte range ${String(resyncs)} times without ` +
              'the upload making progress',
            REPLAN,
          );
        }
        // The chunks TikTok says it holds count as accepted: the caller reads
        // both its progress and the position of a later failure from here, so a
        // resync backwards moves it back too.
        if (index !== chunk.index) progress(index - 1);
        continue;
      }

      if (final && trace.lostResponse) {
        // The retry was refused, but the attempt before it may have landed.
        throw lostFinal(chunk, chunkCount, terminalDetail(result.status));
      }
      throw interrupted(
        chunk,
        chunkCount,
        terminalDetail(result.status),
        result.status === 400 ? PLANNER_BUG : REPLAN,
      );
    }

    // A series of 206s alone lacks a completion receipt (§ 4.8). If an earlier
    // final answer was lost, the catch below preserves that uncertainty.
    const last = opts.plan.chunks[chunkCount - 1];
    throw new TikTokError({
      kind: 'network',
      code: 'upload_interrupted',
      message:
        `All ${String(chunkCount)} chunks were accepted but TikTok never confirmed ` +
        `the transfer (no HTTP 201 after bytes ${String(last?.start)}-${String(last?.end)}).`,
      remediation: REPLAN,
    });
  } catch (cause) {
    if (unansweredFinal && isTikTokError(cause) && cause.code === 'upload_interrupted') {
      throw lostFinal(
        unansweredFinal,
        chunkCount,
        'the retry did not confirm delivery',
        cause,
      );
    }
    throw cause;
  } finally {
    await closeUpload(handle, log);
  }
}

const PLANNER_BUG =
  'TikTok rejected the chunk headers, which means the declared byte size did ' +
  'not match the bytes sent. This is a server bug, not a user error: report it ' +
  'with the byte range above. A fresh preview will re-plan the upload.';

function terminalDetail(status: number): string {
  if (status === 400) return 'HTTP 400 — the chunk headers did not match the bytes';
  if (status === 403)
    return 'HTTP 403 — the upload URL expired (it is valid for one hour)';
  if (status === 404) return 'HTTP 404 — TikTok no longer knows this upload task';
  return `HTTP ${String(status)}`;
}

/**
 * Where to continue after a 416 ("the range does not reflect actual progress").
 *
 * `uploadedBytes` is reported verbatim by `core/http` because its unit is only
 * pinned by probe P-11 — TikTok's `Content-Range: bytes 0-{UPLOADED_BYTES}/…`
 * reads as a last-byte index, while `status/fetch`'s `uploaded_bytes` reads as a
 * count. Both readings are accepted here rather than guessing: a chunk counts as
 * accepted at `end`, and the next chunk is found at either `start` or
 * `start - 1`. Anything that lands mid-chunk is terminal — resuming inside a
 * chunk is not something the plan can express.
 */
function resyncIndex(
  plan: ChunkPlan,
  chunk: ChunkRange,
  chunkCount: number,
  uploadedBytes: number | undefined,
  log: ApiContext['log'],
): number {
  if (uploadedBytes === undefined) {
    const detail = 'HTTP 416 — no progress to resync from for this file';
    const problem = interrupted(chunk, chunkCount, detail, REPLAN);
    if (chunk.index === chunkCount - 1)
      throw lostFinal(chunk, chunkCount, detail, problem);
    throw problem;
  }
  log.warn('chunk range rejected as out of sync', {
    chunk_index: chunk.index,
    uploaded_bytes: uploadedBytes,
  });

  // A retry can rewind the cursor. Interpret the prefix against the full
  // file even when the rejected PUT was replaying an earlier range.
  const last = plan.chunks[chunkCount - 1];
  if (last && uploadedBytes === last.end + 1) return chunkCount;
  if (last && uploadedBytes === last.end) {
    // Complete as a last-byte index, one byte short as a count. Declaring the
    // upload done could hand back a short video as posted; declaring it failed
    // could invite a second post. Until P-11 pins the unit the outcome is
    // unknown (CC-G4).
    throw lostFinal(
      last,
      chunkCount,
      `HTTP 416 with ${String(uploadedBytes)} bytes of progress, which is either ` +
        'every byte or all but one',
    );
  }
  const next = plan.chunks.findIndex(
    (c) => c.start === uploadedBytes || c.start === uploadedBytes + 1,
  );
  if (next === chunk.index) {
    // The rejected range *is* the range TikTok points at. Re-sending it would
    // produce the same 416 forever, so this is a contradiction, not a resync.
    throw interrupted(
      chunk,
      chunkCount,
      `HTTP 416 — TikTok rejected this range but reports progress (${String(uploadedBytes)} ` +
        'bytes) that points back at the same range',
      REPLAN,
    );
  }
  if (next === -1) {
    throw interrupted(
      chunk,
      chunkCount,
      `HTTP 416 — TikTok reports ${String(uploadedBytes)} bytes of progress, which ` +
        'is not a chunk boundary of this plan',
      REPLAN,
    );
  }
  return next;
}

interface ChunkAttemptOptions {
  /** Count actual sends and remember a lost answer across retries. */
  trace: { lostResponse: boolean; attempts: number };
  chunk: ChunkRange;
  chunkCount: number;
  contentRange: string;
  contentType: string;
  attempts: number;
  random: () => number;
  /** The pinned descriptor; each attempt streams its range from it. */
  handle: FileHandle;
  /** What the descriptor looked like when pinned; a retry re-checks it. */
  pinned: BigIntStats;
  uploadUrl: string;
  signal?: AbortSignal;
}

/**
 * One chunk, up to `attempts` times, a fresh body stream per attempt; a file
 * modified under it ends the attempts early.
 *
 * `chunkRetries: 0` is passed deliberately: `putChunk` would disable its own
 * retries for a stream body anyway, and saying so explicitly keeps the retry
 * count in one place instead of two.
 */
async function putChunkWithRetries(
  ctx: ApiContext,
  opts: ChunkAttemptOptions,
): Promise<{ status: number; uploadedBytes?: number }> {
  const deadlineMs = ctx.clock.now() + ctx.settings.uploadTimeoutMs * opts.attempts;
  let lastError: unknown;
  for (let attempt = 1; attempt <= opts.attempts; attempt += 1) {
    opts.signal?.throwIfAborted();
    // The pinned descriptor can change during backoff. Do not start a new
    // stream for those bytes. Preserve the previous error so the caller can
    // distinguish a failed chunk from a lost final response.
    if (attempt > 1 && (await fileProblem(opts.handle, opts.pinned)) !== undefined) break;
    opts.trace.attempts = attempt;
    const source = chunkBody(opts.handle, opts.chunk);
    try {
      return await putChunk({
        uploadUrl: opts.uploadUrl,
        contentRange: opts.contentRange,
        contentType: opts.contentType,
        body: source.body,
        contentLength: opts.chunk.size,
        timeoutMs: ctx.settings.uploadTimeoutMs,
        chunkRetries: 0,
        concurrency: ctx.concurrency,
        ...(ctx.lookup === undefined ? {} : { lookup: ctx.lookup }),
        clock: ctx.clock,
        logger: ctx.log,
        random: opts.random,
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
      });
    } catch (error) {
      // Only a transport-class failure is replayable; a validation error would
      // fail identically forever, and an abort is not an outcome at all.
      if (!isTikTokError(error)) throw error;
      const lost = LOST_RESPONSE.has(error.code);
      // A fully supplied range may have reached the server, even on the
      // only attempt and even if the file changed before the re-stat.
      if (lost && source.complete()) opts.trace.lostResponse = true;
      if (!error.retryable) throw error;
      lastError = error;
      // A short read followed by a size change still identifies a failed body.
      if (attempt === opts.attempts) break;
      const problem = await fileProblem(opts.handle, opts.pinned);
      if (problem === MODIFIED) break;
      if (lost) opts.trace.lostResponse = true;
      if (problem !== undefined) break;
      const nowMs = ctx.clock.now();
      if (nowMs >= deadlineMs) break;
      const wait = chunkRetryWait(error, {
        attempt,
        nowMs,
        deadlineMs,
        random: opts.random,
      });
      ctx.log.debug('retrying chunk', {
        chunk_index: opts.chunk.index,
        attempt,
        backoff_ms: wait,
      });
      await sleepUntil(ctx.clock, nowMs + wait, opts.signal);
    }
  }
  throw lastError;
}
