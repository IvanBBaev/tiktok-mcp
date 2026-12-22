import type { DerivedField, CreatorInfo } from '../api/publish.js';
import type { RateBucketSnapshot } from '../mcp/plan.js';
import {
  type MediaContainer,
  type MediaIssue,
  probeMediaFile,
  checkMedia,
} from '../api/media.js';
import type { Hint, ToolError, ToolResult } from '../mcp/result.js';
import { z } from 'zod';
import { invalidParamsError, publishToolError } from '../mcp/errors.js';
import { basename } from 'node:path';
import type { ToolCtx } from '../mcp/define.js';
import { readCredentialSnapshot, maskOpenId } from '../api/context.js';
import { TikTokError } from '../core/errors.js';
import { urlPrefixUnverifiedError } from './publish-errors.js';

// ---------------------------------------------------------------------------
// Result shapes (TOOLS.md § 3.10)
// ---------------------------------------------------------------------------

export interface AccountBlock {
  profile: string;
  /**
   * From `creator_info`. Absent on the draft tools, which never run that
   * pre-flight — a `video.upload`-only grant may not even carry the scope
   * (§ 3.11), so there is no honest value to put here.
   */
  nickname?: string;
  open_id_masked: string;
}

export interface CreatorBlock {
  privacy_level_options: readonly string[];
  comment_disabled: boolean;
  duet_disabled: boolean;
  stitch_disabled: boolean;
  max_video_post_duration_sec?: number;
}

/** What a `source: "file"` preview tells the user before they approve bytes. */
export interface ChunkSummary {
  file_size: number;
  chunk_size: number;
  chunks: number;
}

export type SourceBlock =
  | { type: 'url'; url: string }
  | {
      type: 'file';
      resolved_path: string;
      file_size: number;
      chunk_summary: ChunkSummary;
    }
  | { type: 'url'; urls: readonly string[]; photo_cover_index: number };

/** `mode: "applied"` — the post or draft exists (or is processing) upstream. */
export interface AppliedData {
  mode: 'applied';
  publish_id: string;
  status: string;
  /** Only once TikTok published it and only for public posts. */
  public_post_id?: string;
  /**
   * Only when `wait_for_completion` saw a terminal FAILED: the same pair
   * `tiktok_get_publish_status` returns (Appendix A), so the reason that came
   * back on the poll is not lost to the caller.
   */
  fail_reason?: string;
  fail_recovery?: string;
  journal: 'recorded' | 'unavailable';
}

/**
 * What the two posting tools return before anything is sent (§ 2.6.1) — the
 * whole of what the user is asked to approve, in one object.
 *
 * `mode: "plan_incomplete"` is the same shape minus the plan: § 2.6.1 step 4
 * refuses to mint one while `privacy_level` is unchosen, and answers with the
 * live options instead of a token.
 */
export interface WritePreview {
  mode: 'plan' | 'plan_incomplete';
  /** Absent exactly when `mode` is `plan_incomplete`. */
  plan_id?: string;
  expires_at?: string;
  /** The fields that kept a plan from being minted; `["privacy_level"]` today. */
  missing?: readonly string[];
  account: AccountBlock;
  action: string;
  /** `post_info` is absent while `privacy_level` is — it cannot be resolved yet. */
  payload: { post_info?: Record<string, unknown>; source: SourceBlock };
  preview: ReturnType<typeof contentPreview>;
  derived?: readonly DerivedField[];
  creator: CreatorBlock;
  audit_restrictions_active: boolean;
  consent_line: string;
  /** Only for a `source: "file"` preview whose header could be read. */
  media_check?: MediaCheck;
  meta: { rate_bucket: RateBucketSnapshot };
}

/**
 * The draft preview: {@link WritePreview} minus everything `creator_info`
 * feeds. That omission is the contract, not an economy — without the
 * pre-flight there is no nickname, no privacy options and no consent line to
 * state, and echoing empty ones would suggest the draft carries settings it
 * does not. There is no `plan_incomplete` twin either: no field is left for
 * the user to choose, so a draft preview is either a plan or an error.
 */
export interface DraftPreview {
  mode: 'plan';
  plan_id: string;
  expires_at: string;
  account: AccountBlock;
  action: string;
  payload: { post_info?: Record<string, unknown>; source: SourceBlock };
  preview: ReturnType<typeof contentPreview>;
  /** Only for a `source: "file"` preview whose header could be read. */
  media_check?: MediaCheck;
  meta: { rate_bucket: RateBucketSnapshot };
}

/**
 * What the media pre-flight read from a local file's header (ROADMAP Phase 5,
 * `api/media.ts`). Advisory: it is reported next to the plan, never digested,
 * never re-checked at apply time and never a reason to refuse — TikTok remains
 * the judge, and a field the probe could not read is simply absent.
 */
export interface MediaCheck {
  container: MediaContainer;
  codec?: string;
  width?: number;
  height?: number;
  fps?: number;
  duration_sec?: number;
  /** The documented limits the file breaks; empty when none was found. */
  issues: readonly MediaIssue[];
}

/** One fixed phrase per issue, so no file-derived text reaches a hint. */
const MEDIA_ISSUE_PHRASES: Readonly<Record<MediaIssue, string>> = Object.freeze({
  container: 'container is not MP4, MOV or WebM',
  codec: 'codec is not H.264, H.265, VP8 or VP9',
  resolution: 'a side is outside 360-4096 px',
  frame_rate: 'frame rate is outside 23-60 FPS',
  duration: 'longer than the allowed post duration',
});

/**
 * Probe a resolved local file for the preview. `maxDurationSec` is the
 * creator's limit where `creator_info` was read; a draft passes nothing and
 * gets the platform maximum. A file that cannot be read yields no check at all.
 */
export async function mediaPreflight(
  path: string,
  maxDurationSec?: number,
): Promise<{ check?: MediaCheck; hint?: Hint }> {
  const probe = await probeMediaFile(path);
  if (probe === undefined) return {};
  const issues = checkMedia(probe, maxDurationSec);
  const check: MediaCheck = {
    container: probe.container,
    ...(probe.codec !== undefined && { codec: probe.codec }),
    ...(probe.width !== undefined && { width: probe.width, height: probe.height }),
    ...(probe.fps !== undefined && { fps: probe.fps }),
    ...(probe.durationSec !== undefined && { duration_sec: probe.durationSec }),
    issues,
  };
  return issues.length === 0 ? { check } : { check, hint: mediaPreflightNote(issues) };
}

/**
 * The pre-flight found limits TikTok documents as rejections. A `note`, not a
 * refusal: the plan is still valid, and the probe can be wrong about an exotic
 * file — but the model should tell the user before spending the upload.
 */
export function mediaPreflightNote(issues: readonly MediaIssue[]): Hint {
  return {
    type: 'note',
    text:
      `Media pre-flight: ${issues.map((issue) => MEDIA_ISSUE_PHRASES[issue]).join('; ')} ` +
      '(see data.media_check). TikTok will likely reject it after upload; re-encode first.',
  };
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

interface Disclosure {
  commercial_content_disclosure?: boolean;
  brand_content_toggle?: boolean;
  brand_organic_toggle?: boolean;
}

export const DISCLOSURE_ARG = z
  .boolean()
  .optional()
  .describe(
    'Commercial content disclosure. If enabled, choose brand_organic_toggle (your brand), brand_content_toggle (a third party), or both. Omit to infer from those choices.',
  );

export function checkDisclosure(args: Disclosure): ToolError | undefined {
  const selected =
    args.brand_content_toggle === true || args.brand_organic_toggle === true;
  if (
    args.commercial_content_disclosure === undefined ||
    args.commercial_content_disclosure === selected
  )
    return undefined;
  return invalidParamsError(
    selected
      ? 'commercial_content_disclosure cannot be false when a brand option is selected.'
      : 'Choose brand_organic_toggle for your own business, brand_content_toggle for a third party, or both before posting commercial content.',
  );
}

const musicPolicy =
  'https://www.tiktok.com/legal/page/global/music-usage-confirmation/en';
const brandPolicy = 'https://www.tiktok.com/legal/page/global/bc-policy/en';

export function consentLine(brandContent: boolean): string {
  const music = `Music Usage Confirmation (${musicPolicy})`;
  const policies = brandContent
    ? `Branded Content Policy (${brandPolicy}) and ${music}`
    : music;
  return `By posting, you agree to TikTok's ${policies}.`;
}

/** Derive display fields from the same source and post info that the plan binds. */
export function contentPreview(
  source: SourceBlock,
  info: Record<string, unknown> = {},
  check?: MediaCheck,
) {
  const label =
    info['brand_content_toggle'] === true
      ? 'Paid partnership'
      : info['brand_organic_toggle'] === true
        ? 'Promotional content'
        : undefined;
  const text = {
    ...(typeof info['title'] === 'string' && { title: info['title'] }),
    ...(typeof info['description'] === 'string' && { caption: info['description'] }),
    ...(typeof info['video_cover_timestamp_ms'] === 'number' && {
      video_cover_timestamp_ms: info['video_cover_timestamp_ms'],
    }),
    ...(label !== undefined && { commercial_label: label }),
  };
  if (source.type === 'file')
    return {
      ...text,
      type: source.type,
      file_name: basename(source.resolved_path),
      file_size: source.file_size,
      ...(check?.duration_sec !== undefined && { duration_sec: check.duration_sec }),
    };
  if ('url' in source) return { ...text, type: source.type, url: source.url };
  return {
    ...text,
    type: source.type,
    urls: [...source.urls],
    photo_cover_index: source.photo_cover_index,
  };
}

export function signalOpt(ctx: ToolCtx): { signal?: AbortSignal } {
  return ctx.signal === undefined ? {} : { signal: ctx.signal };
}

export function creatorBlock(info: CreatorInfo): CreatorBlock {
  return {
    privacy_level_options: info.privacyLevelOptions,
    comment_disabled: info.commentDisabled,
    duet_disabled: info.duetDisabled,
    stitch_disabled: info.stitchDisabled,
    ...(info.maxVideoPostDurationSec === undefined
      ? {}
      : { max_video_post_duration_sec: info.maxVideoPostDurationSec }),
  };
}

/**
 * The `open_id` a plan is bound to. Re-read on every call rather than cached:
 * the credential store is the authority and a re-login can change the account
 * behind a profile name between preview and apply — which is exactly the
 * `plan_mismatch` this binding exists to catch (§ 2.6.3 step 5).
 */
export async function resolveOpenId(ctx: ToolCtx): Promise<string> {
  const profiles = await readCredentialSnapshot(ctx.api);
  const id = profiles.find((entry) => entry.name === ctx.api.profile)?.openId;
  if (!id?.trim()) {
    throw new TikTokError({
      kind: 'auth',
      code: 'profile_not_found',
      message:
        'No account identity is available for this profile. Log in again before publishing.',
    });
  }
  return id;
}

/** Never mint or consume a plan with an empty account binding. */
export async function writeIdentity(ctx: ToolCtx): Promise<string | ToolResult<never>> {
  try {
    return await resolveOpenId(ctx);
  } catch (cause) {
    return { ok: false, error: publishToolError(cause) };
  }
}

/**
 * `open_id` masked for display (§ 2.5) — the preview has to let a user confirm
 * *which* account is about to post without printing the identifier itself.
 */
export function accountBlock(
  profile: string,
  openId: string,
  nickname?: string,
): AccountBlock {
  return {
    profile,
    ...(nickname === undefined ? {} : { nickname }),
    open_id_masked: maskOpenId(openId),
  };
}

/**
 * Whether `target` sits under a verified prefix. Compared parsed, not as raw
 * strings: the origin has to match exactly, so `https://cdn.example.com` does
 * not admit `https://cdn.example.com.attacker.net/…`, and a host spelled in
 * another case still matches the one the operator configured. The path must match
 * exactly or continue at a segment boundary.
 */
function underPrefix(target: URL, prefix: string): boolean {
  let allowed: URL;
  try {
    allowed = new URL(prefix);
  } catch {
    return false;
  }
  if (target.origin !== allowed.origin) return false;
  const path = allowed.pathname;
  return (
    target.pathname === path ||
    target.pathname.startsWith(path.endsWith('/') ? path : path + '/')
  );
}

/**
 * Local URL validation. Both checks are pre-network by contract: an unverified
 * prefix must never become a TikTok round-trip, because TikTok's own refusal
 * would arrive as an opaque upstream code (CC-D10).
 */
export function checkMediaUrl(
  url: string,
  field: string,
  prefixes: readonly string[],
  fileAlternative = true,
): ToolError | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return invalidParamsError(`${field}: must be an absolute URL`);
  }
  if (parsed.protocol !== 'https:') {
    return invalidParamsError(`${field}: must use https://`);
  }
  // CC-D10: credentials in the URL would be handed to TikTok's fetcher and end
  // up in whatever it logs. Refuse locally rather than leak them upstream.
  if (parsed.username !== '' || parsed.password !== '') {
    return invalidParamsError(
      `${field}: must not contain credentials (user:password@host)`,
    );
  }
  if (!prefixes.some((prefix) => underPrefix(parsed, prefix))) {
    return urlPrefixUnverifiedError(field, fileAlternative);
  }
  return undefined;
}
