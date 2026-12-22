/**
 * The video half of the write surface: `tiktok_post_video` (TOOLS.md § 3.10) and
 * `tiktok_upload_video_draft` (§ 3.11).
 *
 * These are the tools that can create something a user cannot undo from here —
 * posts are neither editable nor deletable through the API, and a draft has
 * already left for the user's inbox — so both are built out of the ordering in
 * `publish-common`, which is where § 2.6.3 actually lives. What stays here is
 * only what the two tools do *differently*:
 *
 *   - `tiktok_post_video` runs the `creator_info` pre-flight, resolves a
 *     `post_info` from it, and posts `DIRECT_POST`.
 *   - `tiktok_upload_video_draft` sends no `post_info` at all and never calls
 *     `creator_info` — a `video.upload`-only grant may not carry the scope for
 *     it (§ 3.11) — so it has no `creator` block and no consent line.
 *
 * Both use `video-source` to resolve the input. With `source: "url"` TikTok
 * pulls a verified URL. With `source: "file"` the server
 * uploads a local file under `TT_MEDIA_ROOT` in chunks. The chunked path is the
 * one place where a failure lands *between* "nothing happened" and "the post
 * exists": the init has already minted a `publish_id` by the time the first
 * chunk moves, which is why `dispatchWrite` is told about it the instant it
 * exists rather than when the upload finishes.
 *
 * Layering: `core ← api ← mcp ← tools`.
 */

import {
  type WritePreview,
  type AppliedData,
  type DraftPreview,
  DISCLOSURE_ARG,
  localRefusal,
  writeIdentity,
  signalOpt,
  accountBlock,
  creatorBlock,
  consentLine,
  choosePrivacyHint,
  contentPreview,
  mintPlan,
  executeWrite,
  checkDisclosure,
} from './publish-common.js';
import { type ScheduledData, RUN_AT_ARG, schedulePlanned } from './schedule.js';
import {
  toolInput,
  utf16String,
  type ToolCtx,
  defineTool,
  UPSTREAM_NOTICE,
} from '../mcp/define.js';
import { z } from 'zod';
import {
  SOURCE_DESCRIPTION,
  FILE_PATH_DESCRIPTION,
  VIDEO_URL_DESCRIPTION,
  type ResolvedSource,
  type CheckedSource,
  resolveSource,
  previewMedia,
  videoSender,
  checkSourceArgs,
} from './video-source.js';
import {
  VIDEO_TITLE_MAX,
  PRIVACY_LEVELS,
  type VideoPostInput,
  type CreatorInfo,
  getCreatorInfo,
  auditRestrictionsActive,
  resolveVideoPostInfo,
  initVideoPost,
  initDraftUpload,
} from '../api/publish.js';
import { MEDIA_LIMITS } from '../api/media.js';
import type { ToolResult, Hint } from '../mcp/result.js';
import { publishToolError, invalidParamsError } from '../mcp/errors.js';
import {
  peekPublishBucket,
  publishRateLimits,
  planBinding,
  resolveWriteStep,
} from '../mcp/plan.js';
import { auditRestrictionsNote } from './publish.js';
import { PLAN_ID_PATTERN } from '../mcp/plan-store.js';

const TOOL_NAME = 'tiktok_post_video';
const DRAFT_TOOL_NAME = 'tiktok_upload_video_draft';

/** The `action` line of a preview — what the user is being asked to approve. */
const ACTION = 'DIRECT_POST video';
const DRAFT_ACTION = 'MEDIA_UPLOAD video draft';

/** Upstream `post_mode`, part of the digested payload (§ 2.6.2). */
const POST_MODE = 'DIRECT_POST';
const DRAFT_POST_MODE = 'MEDIA_UPLOAD';

// ---------------------------------------------------------------------------
// Result shapes (TOOLS.md § 3.10, § 3.11)
// ---------------------------------------------------------------------------

export type PostVideoData = WritePreview | AppliedData | ScheduledData;

export type UploadDraftData = DraftPreview | AppliedData | ScheduledData;

// ---------------------------------------------------------------------------
// Input (TOOLS.md § 3.10)
// ---------------------------------------------------------------------------

const DESCRIPTION =
  "Post a video DIRECTLY to the authenticated account's TikTok profile — it goes live without " +
  'further user action once TikTok finishes processing. Requires scope video.publish. Use when ' +
  'the user says "post/publish this video". NOT for "send it to my drafts" — use ' +
  'tiktok_upload_video_draft for that. Posts cannot be edited or deleted through this server; ' +
  'removal requires the TikTok app.\n\n' +
  'Two-step contract: calling WITHOUT plan_id validates everything (file or URL, title, ' +
  'toggles, live creator settings) and returns a preview plus a single-use plan_id valid for ' +
  '10 minutes — no post is created. Show the preview to the user, including the consent line ' +
  'it contains. After the user explicitly approves, call again with identical arguments plus ' +
  'plan_id to execute. privacy_level has NO default: the user must pick one of the options ' +
  'listed in the preview (unaudited apps: SELF_ONLY only — the post will be private).\n\n' +
  'Rate limits: 6 posts/min (enforced locally) and roughly 15 posts/24 h per account shared ' +
  "across ALL apps using TikTok's API. On success the call returns publish_id immediately; " +
  'processing continues asynchronously — follow the returned poll hint to ' +
  'tiktok_get_publish_status.';

const POST_VIDEO_INPUT = toolInput({
  source: z.enum(['file', 'url']).describe(SOURCE_DESCRIPTION),
  file_path: z.string().min(1).optional().describe(FILE_PATH_DESCRIPTION),
  video_url: z.string().min(1).optional().describe(VIDEO_URL_DESCRIPTION),
  title: utf16String(VIDEO_TITLE_MAX)
    .optional()
    .describe(
      'Caption. Up to 2200 UTF-16 code units (emoji count as 2, the way TikTok counts). ' +
        '#hashtags and @mentions are parsed by TikTok. Omit for an untitled post.',
    ),
  privacy_level: z
    .enum(PRIVACY_LEVELS)
    .optional()
    .describe(
      'Who can see the post. NO default — the user must choose from the options in the preview ' +
        '(they depend on account type and app audit status; unaudited apps allow only ' +
        'SELF_ONLY). A preview without this field returns the options and no plan_id.',
    ),
  disable_comment: z
    .boolean()
    .optional()
    .describe(
      'Comments are off by default. Set false only if the user explicitly enables them. Creator restrictions still apply.',
    ),
  disable_duet: z
    .boolean()
    .optional()
    .describe(
      'Duets are off by default. Set false only if the user explicitly enables them. Creator restrictions still apply.',
    ),
  disable_stitch: z
    .boolean()
    .optional()
    .describe(
      'Stitches are off by default. Set false only if the user explicitly enables them. Creator restrictions still apply.',
    ),
  video_cover_timestamp_ms: z
    .number()
    .int()
    .min(0)
    .max(MEDIA_LIMITS.maxDurationSec * 1000)
    .optional()
    .describe(
      "Video frame to use as the cover, in milliseconds from the start. Omit for TikTok's " +
        'default.',
    ),
  commercial_content_disclosure: DISCLOSURE_ARG,
  brand_content_toggle: z
    .boolean()
    .optional()
    .describe(
      'true ONLY when the user states this is paid partnership / branded content for a third ' +
        'party. Incompatible with privacy_level SELF_ONLY — and therefore unavailable while the ' +
        'app is unaudited. Adds the Branded Content consent line to the preview.',
    ),
  brand_organic_toggle: z
    .boolean()
    .optional()
    .describe(
      "true when the post promotes the user's OWN business (organic branded content).",
    ),
  is_aigc: z
    .boolean()
    .optional()
    .describe(
      'Label the post as AI-generated content on TikTok. Defaults to true because posts made ' +
        'through an AI assistant usually are. Set false only if the user confirms the content is ' +
        'not AI-generated.',
    ),
  wait_for_completion: z
    .boolean()
    .optional()
    .describe(
      'After a successful apply, keep polling publish status inside this call (up to ~60 s) ' +
        'before returning. Default false: return publish_id immediately with a poll hint — ' +
        'prefer that; long calls risk client timeouts, and a timed-out write call must never be ' +
        're-run blindly.',
    ),
  plan_id: z
    .string()
    .optional()
    .describe(
      "Execution token from this tool's own preview. Present = execute the previewed post. " +
        'Single-use, expires 10 minutes after the preview, bound to the exact previewed payload ' +
        'and this account. Never invent or reuse one.',
    ),
  force: z
    .boolean()
    .optional()
    .describe(
      'Override the duplicate guard. Set true only after verifying via ' +
        'tiktok_list_publish_journal and tiktok_get_publish_status that the earlier identical ' +
        'attempt did not create a post.',
    ),
  run_at: RUN_AT_ARG,
});

type PostVideoInput = z.infer<typeof POST_VIDEO_INPUT>;

// ---------------------------------------------------------------------------
// Payload assembly (§ 2.6.2)
// ---------------------------------------------------------------------------

/** Tool arguments → the `api/publish` input shape. Snake case stops here. */
function toVideoPostInput(args: PostVideoInput, privacyLevel: string): VideoPostInput {
  return {
    ...(args.title === undefined ? {} : { title: args.title }),
    privacyLevel,
    ...(args.disable_comment === undefined
      ? {}
      : { disableComment: args.disable_comment }),
    ...(args.disable_duet === undefined ? {} : { disableDuet: args.disable_duet }),
    ...(args.disable_stitch === undefined ? {} : { disableStitch: args.disable_stitch }),
    ...(args.video_cover_timestamp_ms === undefined
      ? {}
      : { videoCoverTimestampMs: args.video_cover_timestamp_ms }),
    ...(args.brand_content_toggle === undefined
      ? {}
      : { brandContentToggle: args.brand_content_toggle }),
    ...(args.brand_organic_toggle === undefined
      ? {}
      : { brandOrganicToggle: args.brand_organic_toggle }),
    ...(args.is_aigc === undefined ? {} : { isAigc: args.is_aigc }),
  };
}

/**
 * What gets digested (§ 2.6.2): the fully resolved upstream payload, control
 * fields excluded by construction. Preview and apply build it through this one
 * function, so the two digests can only differ if the payload really did.
 */
function digestedPayload(
  postInfo: Record<string, unknown>,
  src: ResolvedSource,
): Record<string, unknown> {
  return {
    post_info: postInfo,
    post_mode: POST_MODE,
    source_info: src.digestSource,
  };
}

/** The draft's payload carries no `post_info` — the inbox init accepts none. */
function draftDigestedPayload(src: ResolvedSource): Record<string, unknown> {
  return { post_mode: DRAFT_POST_MODE, source_info: src.digestSource };
}

// ---------------------------------------------------------------------------
// tiktok_post_video — preview (TOOLS.md § 2.6.1)
// ---------------------------------------------------------------------------

async function previewPost(
  args: PostVideoInput,
  ctx: ToolCtx,
  src: CheckedSource,
): Promise<ToolResult<PostVideoData>> {
  const { api } = ctx;

  const source = await resolveSource(ctx, src);
  if (!source.ok) return localRefusal(source.error, TOOL_NAME);

  // A preview is a read: it makes no publish, init or upload request, so it
  // never spends a publish token and never fails on an empty bucket (§ 2.6.1).
  // The bucket state is *reported* instead, so the model can see whether the
  // apply it is about to ask approval for will be accepted.
  const openId = await writeIdentity(ctx);
  if (typeof openId !== 'string') return openId;
  let creator: CreatorInfo;
  try {
    creator = await getCreatorInfo(api, signalOpt(ctx));
  } catch (cause) {
    return { ok: false, error: publishToolError(cause) };
  }

  const restricted = auditRestrictionsActive(creator);
  const media = await previewMedia(source.value, creator.maxVideoPostDurationSec);
  const shared = {
    account: accountBlock(api.profile, openId, creator.nickname),
    action: ACTION,
    creator: creatorBlock(creator),
    audit_restrictions_active: restricted,
    consent_line: consentLine(args.brand_content_toggle === true),
    ...(media.check !== undefined && { media_check: media.check }),
    meta: {
      rate_bucket: peekPublishBucket(
        ctx.state,
        api.profile,
        api.clock,
        publishRateLimits(api.settings),
      ),
    },
  };

  // § 2.6.1 step 4: no privacy level, no plan. The result still carries the
  // live options, because the whole point is to let the user choose from them.
  if (args.privacy_level === undefined) {
    const hints: Hint[] = [choosePrivacyHint(TOOL_NAME, creator.privacyLevelOptions)];
    if (restricted) hints.push(auditRestrictionsNote());
    if (media.hint !== undefined) hints.push(media.hint);
    return {
      ok: true,
      data: {
        mode: 'plan_incomplete',
        ...shared,
        preview: contentPreview(source.value.block, args, media.check),
        payload: { source: source.value.block },
        missing: ['privacy_level'],
      },
      hints,
    };
  }

  let resolved;
  try {
    resolved = resolveVideoPostInfo(toVideoPostInput(args, args.privacy_level), creator, {
      isAigc: api.settings.defaultAigcLabel,
    });
  } catch (cause) {
    return { ok: false, error: publishToolError(cause) };
  }

  const plan = mintPlan(
    ctx,
    TOOL_NAME,
    planBinding(digestedPayload(resolved.postInfo, source.value)),
    openId,
    source.value.fileIdentity,
  );

  const hints: Hint[] = [plan.hint];
  if (restricted) hints.push(auditRestrictionsNote());
  if (media.hint !== undefined) hints.push(media.hint);

  return {
    ok: true,
    data: {
      mode: 'plan',
      plan_id: plan.planId,
      expires_at: plan.expiresAt,
      ...shared,
      preview: contentPreview(source.value.block, resolved.postInfo, media.check),
      payload: { post_info: resolved.postInfo, source: source.value.block },
      derived: resolved.derived,
    },
    hints,
  };
}

// ---------------------------------------------------------------------------
// tiktok_post_video — apply (TOOLS.md § 2.6.3)
// ---------------------------------------------------------------------------

async function executePost(
  args: PostVideoInput,
  ctx: ToolCtx,
  src: CheckedSource,
  planId: string | undefined,
): Promise<ToolResult<PostVideoData>> {
  return await executeWrite(
    {
      ctx,
      args,
      planId,
      toolName: TOOL_NAME,
      title: args.title ?? '',
      action: 'Publish a video',
    },
    {
      mode: POST_MODE,
      source: () => resolveSource(ctx, src),
      schedule: schedulePlanned,
      privacy: args.privacy_level,
      prepare: (source, creator, privacy) => {
        const { postInfo } = resolveVideoPostInfo(
          toVideoPostInput(args, privacy),
          creator,
          { isAigc: ctx.api.settings.defaultAigcLabel },
        );
        return {
          postInfo,
          payload: digestedPayload(postInfo, source),
          send: videoSender(ctx, source, async (videoSource) =>
            initVideoPost(ctx.api, { postInfo, source: videoSource, ...signalOpt(ctx) }),
          ),
        };
      },
    },
  );
}

// ---------------------------------------------------------------------------
// tiktok_post_video (§ 3.10)
// ---------------------------------------------------------------------------

export const postVideoTool = defineTool<PostVideoInput, PostVideoData>({
  name: TOOL_NAME,
  title: 'Post a video to TikTok',
  description:
    DESCRIPTION + ' Scheduling with run_at is Experimental. ' + UPSTREAM_NOTICE,
  package: 'publish-write',
  scopes: ['video.publish'],
  annotations: {
    readOnlyHint: false,
    // The post is public and cannot be edited or deleted through this server.
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  input: POST_VIDEO_INPUT,
  handler: async (args, ctx): Promise<ToolResult<PostVideoData>> => {
    // Checked here rather than with `.refine()`: a refinement makes the schema a
    // `ZodEffects`, and the JSON Schema agents read loses the object shape.
    if (args.plan_id !== undefined && !PLAN_ID_PATTERN.test(args.plan_id)) {
      return {
        ok: false,
        error: invalidParamsError(
          'plan_id: not a plan_id this tool issued — call without plan_id to get a fresh preview',
        ),
      };
    }

    const checked = checkSourceArgs(args, ctx.api.settings.verifiedUrlPrefixes);
    if (!checked.ok) return localRefusal(checked.error, TOOL_NAME);

    // `deny` never reaches here — the package is not registered at all.
    const disclosureError = checkDisclosure(args);
    if (disclosureError !== undefined) return localRefusal(disclosureError, TOOL_NAME);

    const decision = resolveWriteStep(args.plan_id, ctx.api.settings.writeMode);
    return decision.step === 'preview'
      ? await previewPost(args, ctx, checked.value)
      : await executePost(args, ctx, checked.value, decision.planId);
  },
});

// ---------------------------------------------------------------------------
// tiktok_upload_video_draft (TOOLS.md § 3.11)
// ---------------------------------------------------------------------------

const DRAFT_DESCRIPTION =
  "Upload a video to the user's TikTok INBOX as a draft — the user must open the TikTok app " +
  'notification, edit, and publish it themselves; nothing goes live from this call. Requires ' +
  'scope video.upload (NOT video.publish — this tool works on draft-only authorizations). Use ' +
  'when the user says "send it to my drafts / I\'ll finish it in the app". NOT for direct ' +
  'publishing — use tiktok_post_video. Drafts carry no caption, privacy, or toggles — the user ' +
  'sets those in the app — so this tool takes only the video source. Same preview/plan_id ' +
  'contract as tiktok_post_video. TikTok allows at most 5 unpublished API drafts per account ' +
  'per 24 h; unopened drafts expire on their own. After success, tell the user to open the ' +
  'TikTok app inbox notification to finish the post.';

const UPLOAD_DRAFT_INPUT = toolInput({
  source: z.enum(['file', 'url']).describe(SOURCE_DESCRIPTION),
  file_path: z.string().min(1).optional().describe(FILE_PATH_DESCRIPTION),
  video_url: z.string().min(1).optional().describe(VIDEO_URL_DESCRIPTION),
  wait_for_completion: z
    .boolean()
    .optional()
    .describe(
      'After a successful apply, keep polling publish status inside this call (up to ~60 s) ' +
        'before returning; the terminal status for a draft is SEND_TO_USER_INBOX. Default ' +
        'false: return publish_id immediately with a poll hint — prefer that; long calls risk ' +
        'client timeouts, and a timed-out write call must never be re-run blindly.',
    ),
  plan_id: z
    .string()
    .optional()
    .describe(
      "Execution token from this tool's own preview. Present = execute the previewed upload. " +
        'Single-use, expires 10 minutes after the preview, bound to the exact previewed payload ' +
        'and this account. Never invent or reuse one.',
    ),
  force: z
    .boolean()
    .optional()
    .describe(
      'Override the duplicate guard. Set true only after verifying via ' +
        'tiktok_list_publish_journal and tiktok_get_publish_status that the earlier identical ' +
        'attempt did not create a draft.',
    ),
  run_at: RUN_AT_ARG,
});

type UploadDraftInput = z.infer<typeof UPLOAD_DRAFT_INPUT>;

/**
 * No `plan_incomplete` branch exists here, and cannot: that mode is § 2.6.1's
 * answer to a missing `privacy_level`, and this tool has no field a user must
 * still choose. A draft preview is either a plan or an error.
 */
async function previewDraft(
  ctx: ToolCtx,
  src: CheckedSource,
): Promise<ToolResult<UploadDraftData>> {
  const { api } = ctx;

  const source = await resolveSource(ctx, src);
  if (!source.ok) return localRefusal(source.error, DRAFT_TOOL_NAME);

  const openId = await writeIdentity(ctx);
  if (typeof openId !== 'string') return openId;
  const plan = mintPlan(
    ctx,
    DRAFT_TOOL_NAME,
    planBinding(draftDigestedPayload(source.value)),
    openId,
    source.value.fileIdentity,
  );
  // No creator_info on a draft (§ 3.11), so the platform maximum stands in.
  const media = await previewMedia(source.value);

  return {
    ok: true,
    data: {
      mode: 'plan',
      plan_id: plan.planId,
      expires_at: plan.expiresAt,
      account: accountBlock(api.profile, openId),
      action: DRAFT_ACTION,
      preview: contentPreview(source.value.block, undefined, media.check),
      payload: { source: source.value.block },
      ...(media.check !== undefined && { media_check: media.check }),
      meta: {
        rate_bucket: peekPublishBucket(
          ctx.state,
          api.profile,
          api.clock,
          publishRateLimits(api.settings),
        ),
      },
    },
    hints: media.hint === undefined ? [plan.hint] : [plan.hint, media.hint],
  };
}

async function executeDraft(
  args: UploadDraftInput,
  ctx: ToolCtx,
  src: CheckedSource,
  planId: string | undefined,
): Promise<ToolResult<UploadDraftData>> {
  return await executeWrite(
    {
      ctx,
      args,
      planId,
      toolName: DRAFT_TOOL_NAME,
      title: '',
      action: 'Upload a video to the TikTok inbox as a draft',
    },
    {
      mode: DRAFT_POST_MODE,
      source: () => resolveSource(ctx, src),
      schedule: schedulePlanned,
      prepare: (source) => {
        return {
          payload: draftDigestedPayload(source),
          send: videoSender(ctx, source, async (videoSource) =>
            initDraftUpload(ctx.api, { source: videoSource, ...signalOpt(ctx) }),
          ),
        };
      },
    },
  );
}

export const uploadVideoDraftTool = defineTool<UploadDraftInput, UploadDraftData>({
  name: DRAFT_TOOL_NAME,
  title: 'Upload a video draft to the TikTok inbox',
  description:
    DRAFT_DESCRIPTION + ' Scheduling with run_at is Experimental. ' + UPSTREAM_NOTICE,
  package: 'publish-write',
  // NOT video.publish: the whole point of this tool is that it works on a
  // draft-only grant (§ 3.11).
  scopes: ['video.upload'],
  annotations: {
    readOnlyHint: false,
    // Nothing goes live, but the draft has left for the user's inbox and this
    // server cannot retract it — and it has spent pending-share quota (§ 3.11).
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  input: UPLOAD_DRAFT_INPUT,
  handler: async (args, ctx): Promise<ToolResult<UploadDraftData>> => {
    if (args.plan_id !== undefined && !PLAN_ID_PATTERN.test(args.plan_id)) {
      return {
        ok: false,
        error: invalidParamsError(
          'plan_id: not a plan_id this tool issued — call without plan_id to get a fresh preview',
        ),
      };
    }

    const checked = checkSourceArgs(args, ctx.api.settings.verifiedUrlPrefixes);
    if (!checked.ok) return localRefusal(checked.error, DRAFT_TOOL_NAME);

    const decision = resolveWriteStep(args.plan_id, ctx.api.settings.writeMode);
    return decision.step === 'preview'
      ? await previewDraft(ctx, checked.value)
      : await executeDraft(args, ctx, checked.value, decision.planId);
  },
});
