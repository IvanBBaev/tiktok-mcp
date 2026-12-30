import {
  type SourceBlock,
  checkMediaUrl,
  mediaPreflight,
  type DispatchOptions,
  type ChunkPosition,
  signalOpt,
} from './publish-common.js';
import type { IntentSource } from '../mcp/journal.js';
import type {
  PullFromUrlSource,
  FileUploadSource,
  VideoSource,
  PublishInitResult,
} from '../api/publish.js';
import {
  type MediaFile,
  type ChunkPlan,
  resolveMediaFile,
  planChunks,
  verifyMediaFile,
  uploadFile,
  contentTypeFor,
} from '../api/upload.js';
import type { ToolError } from '../mcp/result.js';
import { invalidParamsError, publishToolError } from '../mcp/errors.js';
import type { ToolCtx } from '../mcp/define.js';
import { displayPath } from '../core/config.js';

// ---------------------------------------------------------------------------
// The byte source, shared by both tools (TOOLS.md § 3.10 input rows)
// ---------------------------------------------------------------------------

/** The two source fields, as both tools' schemas expose them. */
interface SourceArgs {
  source: 'file' | 'url';
  file_path?: string;
  video_url?: string;
}

/**
 * One resolution, four consumers: what the preview shows, what the init sends,
 * what the digest binds, and what the journal records. One member per kind of
 * source, because a file — and only a file — has bytes to move after the init,
 * and the init it sends is the one whose answer carries the `upload_url` they
 * go to.
 */
export type ResolvedSource = ResolvedUrlSource | ResolvedFileSource;

interface ResolvedSourceBase {
  block: SourceBlock;
  /** The `source_info` half of the digested payload (§ 2.6.2). */
  digestSource: Record<string, unknown>;
  intent: IntentSource;
  /**
   * The local file's identity (CC-D3), bound to the plan beside the digest —
   * never digested and never sent upstream. See `PlanRecord.fileIdentity`.
   */
  fileIdentity?: string;
}

interface ResolvedUrlSource extends ResolvedSourceBase {
  init: PullFromUrlSource;
  intent: 'PULL_FROM_URL';
}

interface ResolvedFileSource extends ResolvedSourceBase {
  init: FileUploadSource;
  intent: 'FILE_UPLOAD';
  file: { media: MediaFile; plan: ChunkPlan };
}

export const SOURCE_DESCRIPTION =
  'Where the video bytes come from. "file": a local file under the ' +
  'operator-configured TT_MEDIA_ROOT, uploaded in chunks. "url": TikTok pulls from an HTTPS ' +
  'URL that must match a verified prefix in TT_VERIFIED_URL_PREFIXES.';

export const FILE_PATH_DESCRIPTION =
  'Path to the video file (absolute, or relative to TT_MEDIA_ROOT). Must resolve inside ' +
  'TT_MEDIA_ROOT; checked at preview and re-checked at apply. Mutually exclusive with video_url.';

export const VIDEO_URL_DESCRIPTION =
  'HTTPS URL of the video. Must start with one of the verified URL prefixes; TikTok refuses ' +
  'pulls from unverified domains. Must serve the bytes without redirects and stay reachable ' +
  'for about 1 hour. Mutually exclusive with file_path.';

/**
 * The source the caller chose, once the cross-field rules have been checked —
 * one field, present, instead of two that are optional apart.
 *
 * This is the discrimination § 3.10 describes, expressed where it can be
 * expressed. The schema cannot carry it: a `z.discriminatedUnion` produces a
 * JSON Schema with no top-level object shape, which both `mcp/define`'s
 * strictness probe and the models reading the manifest depend on, so the flat
 * strict object stays. What {@link checkSourceArgs} proves imperatively is
 * therefore handed on as a value the rest of the module can use without
 * re-asking — which is what keeps the pairing from having to be re-asserted at
 * every consumer with a fallback no call can reach.
 */
export type CheckedSource =
  { source: 'url'; url: string } | { source: 'file'; path: string };

/**
 * The cross-field half of the schema, checked imperatively — see
 * {@link CheckedSource} for why it cannot live in the schema itself.
 *
 * It returns the source rather than just an error: each `undefined` check below
 * narrows the argument it guards, so handing that narrowed value on is free,
 * while handing on only the *absence of an error* would throw the proof away
 * and leave every consumer to re-derive it.
 */
export function checkSourceArgs(
  args: SourceArgs,
  prefixes: readonly string[],
): { ok: true; value: CheckedSource } | { ok: false; error: ToolError } {
  if (args.source === 'url') {
    if (args.file_path !== undefined) {
      return {
        ok: false,
        error: invalidParamsError(
          'file_path: must not be set when source is "url" — the two are mutually exclusive',
        ),
      };
    }
    const url = args.video_url;
    if (url === undefined) {
      return {
        ok: false,
        error: invalidParamsError('video_url: required when source is "url"'),
      };
    }
    const refused = checkMediaUrl(url, 'video_url', prefixes);
    return refused === undefined
      ? { ok: true, value: { source: 'url', url } }
      : { ok: false, error: refused };
  }
  if (args.video_url !== undefined) {
    return {
      ok: false,
      error: invalidParamsError(
        'video_url: must not be set when source is "file" — the two are mutually exclusive',
      ),
    };
  }
  const path = args.file_path;
  if (path === undefined) {
    return {
      ok: false,
      error: invalidParamsError('file_path: required when source is "file"'),
    };
  }
  return { ok: true, value: { source: 'file', path } };
}

/**
 * The CC-D3 identity as one opaque string: size, modification time, device and
 * inode — the same four fields `verifyMediaFile` holds the upload to.
 */
function fileIdentityOf(media: MediaFile): string {
  return [media.size, media.mtimeMs, media.dev, media.ino].map(String).join(':');
}

/**
 * Resolve the source the same way in the preview and in the apply.
 *
 * For a file this stats the disk, confines the path to `TT_MEDIA_ROOT` and
 * computes the chunk plan — all before the rate token is spent on the preview
 * side, and before the digest on the apply side, because the resolved path and
 * size are part of what the user approved. A file swapped between the two calls
 * therefore surfaces as `plan_mismatch` rather than as a silent upload of
 * different bytes (CC-D3) — a different path or size through the digest, and a
 * same-size replacement or rewrite in place through the identity the plan
 * binds beside it.
 */
export async function resolveSource(
  ctx: ToolCtx,
  src: CheckedSource,
): Promise<{ ok: true; value: ResolvedSource } | { ok: false; error: ToolError }> {
  if (src.source === 'url') {
    const { url } = src;
    return {
      ok: true,
      value: {
        block: { type: 'url', url },
        init: { source: 'PULL_FROM_URL', videoUrl: url },
        digestSource: { source: 'PULL_FROM_URL', video_url: url },
        intent: 'PULL_FROM_URL',
      },
    };
  }

  let media: MediaFile;
  let plan: ChunkPlan;
  try {
    media = await resolveMediaFile(src.path, ctx.api.settings.mediaRoot);
    plan = planChunks(media.size);
  } catch (cause) {
    return { ok: false, error: publishToolError(cause) };
  }

  return {
    ok: true,
    value: {
      block: {
        type: 'file',
        resolved_path: displayPath(media.path),
        file_size: media.size,
        chunk_summary: {
          file_size: media.size,
          chunk_size: plan.chunkSize,
          chunks: plan.totalChunkCount,
        },
      },
      init: {
        source: 'FILE_UPLOAD',
        videoSize: media.size,
        chunkSize: plan.chunkSize,
        totalChunkCount: plan.totalChunkCount,
      },
      // `resolved_path` is not sent upstream, and it is digested anyway: the
      // user approved *this* file, and two different files of identical size
      // would otherwise share a digest and be interchangeable under one plan.
      digestSource: {
        source: 'FILE_UPLOAD',
        video_size: media.size,
        chunk_size: plan.chunkSize,
        total_chunk_count: plan.totalChunkCount,
        resolved_path: media.path,
      },
      intent: 'FILE_UPLOAD',
      fileIdentity: fileIdentityOf(media),
      file: { media, plan },
    },
  };
}

/**
 * The preview-only media pre-flight. A URL source has no local bytes to read;
 * TikTok fetches them itself, so there is nothing to probe.
 */
export function previewMedia(
  source: ResolvedSource,
  maxDurationSec?: number,
): Promise<Awaited<ReturnType<typeof mediaPreflight>>> {
  return source.intent === 'FILE_UPLOAD'
    ? mediaPreflight(source.file.media.path, maxDurationSec)
    : Promise.resolve({});
}

/**
 * The upstream half of a dispatch: init, then — for a file — move the bytes.
 *
 * `report` fires between the two, and everything about how a failure is
 * classified hangs off that call: after it, a `publish_id` exists upstream no
 * matter what the chunks do (CC-B4). A URL source has no second phase — its
 * init is the last thing that can fail — so it reports nothing and simply
 * resolves with the `publish_id`. The re-stat immediately before the first PUT
 * closes the last window, where a file could change between the digest and the
 * transfer.
 *
 * `init` is generic in the source it is handed so that its answer is typed by
 * that source ({@link PublishInitResult}): the file branch asks with a
 * `FILE_UPLOAD` and gets the `upload_url` it PUTs to as a plain string.
 */
export function videoSender(
  ctx: ToolCtx,
  src: ResolvedSource,
  init: <S extends VideoSource>(source: S) => Promise<PublishInitResult<S>>,
): DispatchOptions['send'] {
  if (src.intent === 'PULL_FROM_URL') {
    return async () => (await init(src.init)).publishId;
  }

  const { init: fileSource, file } = src;
  let done = 0;
  let reported = 0;
  // A 206 for every chunk still lacks the final receipt. In that case the
  // failure belongs to the last range, never a nonexistent following one.
  const position = (): ChunkPosition => ({
    chunk: Math.min(done + 1, file.plan.totalChunkCount),
    total: file.plan.totalChunkCount,
  });
  return async (report) => {
    const started = await init(fileSource);
    report({ publishId: started.publishId, position });
    const media = await verifyMediaFile(file.media, ctx.api.settings.mediaRoot);
    await uploadFile(ctx.api, {
      filePath: media.path,
      plan: file.plan,
      // A `FILE_UPLOAD` init answers with an `upload_url` or not at all —
      // `initResult` refuses the payload that lacks one, which is what lets
      // the result type promise the string here. Pinned by `a FILE_UPLOAD init
      // without an upload_url is upstream_error and sends no chunk (§ 3.0)`.
      uploadUrl: started.uploadUrl,
      contentType: contentTypeFor(media.path),
      // The upload reads through one descriptor, checked against this.
      identity: media,
      ...signalOpt(ctx),
      onProgress: (chunkIndex, totalChunks) => {
        done = chunkIndex + 1;
        // A resync can move `done` back; MCP progress must only increase.
        if (done <= reported) return;
        reported = done;
        // Forward the result so the upload can also observe a rejected notification.
        return ctx.progress?.(done, totalChunks);
      },
    });
    return started.publishId;
  };
}
