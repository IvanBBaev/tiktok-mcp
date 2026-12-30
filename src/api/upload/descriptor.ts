/** File checks must preserve the outcome of an upload already sent. */
import type { BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';

import { TikTokError } from '../../core/errors.js';
import type { Logger } from '../../core/log.js';
import type { ChunkRange } from './chunks.js';

type Stamp = Pick<BigIntStats, 'size' | 'mtimeNs'>;
interface UploadDescriptor {
  stat(options: { bigint: true }): Promise<Stamp>;
}

export const MODIFIED = 'the media file was modified during the upload';
const UNAVAILABLE = 'the media file could not be verified during the upload';

export const AMBIGUOUS =
  'Check the publish status for this publish_id before doing anything else: the ' +
  'post may exist. Only if it does not should a fresh preview and apply create a ' +
  'NEW publish attempt.';

export async function fileProblem(
  handle: UploadDescriptor,
  pinned: Stamp,
): Promise<typeof MODIFIED | typeof UNAVAILABLE | undefined> {
  try {
    const current = await handle.stat({ bigint: true });
    if (current.size !== pinned.size || current.mtimeNs !== pinned.mtimeNs)
      return MODIFIED;
    return undefined;
  } catch {
    // A failed re-stat says nothing about which bytes reached the endpoint.
    return UNAVAILABLE;
  }
}

/**
 * The re-stat before each chunk cannot see a rewrite that lands while the
 * chunk that completes the upload is being read: there is no next chunk to
 * check before. So completion is checked once more, after TikTok said so.
 *
 * Not `upload_interrupted`: TikTok holds a complete upload and posts what
 * completes, so "failed, it will expire on its own" would be false and would
 * let the duplicate guard wave a second post through. What it received may mix
 * the verified bytes with the new ones, and whether that becomes a post is
 * unknown — the same answer as a final chunk whose 201 was lost (CC-G4).
 * Progress is not reported for the chunk, so the failure names it.
 */
export async function assertIntactAtCompletion(
  handle: UploadDescriptor,
  pinned: Stamp,
  chunk: ChunkRange,
  chunkCount: number,
): Promise<void> {
  const problem = await fileProblem(handle, pinned);
  if (problem === undefined) return;
  const detail =
    problem === MODIFIED
      ? `${MODIFIED}: what it received may mix the original bytes with the new ones.`
      : `${problem}. Check the post status before another upload.`;
  throw new TikTokError({
    kind: 'network',
    code: 'network_ambiguous',
    message:
      `TikTok accepted chunk ${String(chunk.index + 1)}/${String(chunkCount)} ` +
      `(bytes ${String(chunk.start)}-${String(chunk.end)}) as the end of the upload, ` +
      `but ${detail}`,
    remediation: AMBIGUOUS,
  });
}

/** A local cleanup error cannot retract a completed PUT or replace an earlier failure. */
export async function closeUpload(
  handle: Pick<FileHandle, 'close'>,
  log: Pick<Logger, 'warn'>,
): Promise<void> {
  try {
    await handle.close();
  } catch {
    log.warn('could not close the upload file descriptor');
  }
}
