/**
 * The machinery the four write tools share (TOOLS.md § 3.10–§ 3.13).
 *
 * `tiktok_post_video`, `tiktok_upload_video_draft`, `tiktok_post_photos` and
 * `tiktok_upload_photos_draft` differ in three places only — what they validate,
 * what they send, and whether they run the `creator_info` pre-flight. Everything
 * between those points is the same contract: the same catalog errors, the same
 * hint texts, the same plan guards, and above all the same § 2.6.3 ordering,
 * which is a safety property rather than a convenience:
 *
 *   1. validate locally           — nothing sent, nothing consumed
 *   2. check the local rate bucket — refuses before any network (§ 2.8); the
 *                                   token itself is only taken at step 7
 *   3. re-resolve through the preview's own code path
 *   4. recompute the payload digest
 *   5. verify the plan            — two codes only, § 2.6.3
 *   6. duplicate guard            — BEFORE consumption, so a refusal leaves the
 *                                   same plan_id appliable with force: true
 *   7. consume the plan, then take the rate token — atomic, before the
 *                                   init dispatch (CC-E7)
 *   8. journal the intent         — fsync'd, before the request leaves
 *   9. dispatch, then journal the outcome
 *
 * Steps 5–7 live in {@link runPlanGuards} and step 8–9 in {@link dispatchWrite}
 * for one reason: four hand-written copies of an ordering this delicate would
 * drift, and the drift would only ever show up as a double post.
 *
 * Layering: `core ← api ← mcp ← tools`.
 */

export {
  type AccountBlock,
  type CreatorBlock,
  type ChunkSummary,
  type SourceBlock,
  type AppliedData,
  type WritePreview,
  type DraftPreview,
  type MediaCheck,
  mediaPreflight,
  mediaPreflightNote,
  DISCLOSURE_ARG,
  checkDisclosure,
  consentLine,
  contentPreview,
  signalOpt,
  creatorBlock,
  resolveOpenId,
  writeIdentity,
  accountBlock,
  checkMediaUrl,
} from './publish-preview.js';
export {
  urlPrefixUnverifiedError,
  networkUnsentError,
  networkAmbiguousError,
  uploadInterruptedError,
  possibleDuplicateError,
  pollHint,
  stillProcessingAfterApplyHint,
  journalUnavailableNote,
  choosePrivacyHint,
  draftInboxHint,
  moveFileHint,
  hostMediaHint,
  userActionHint,
  localRefusal,
  inFlightDuplicateError,
} from './publish-errors.js';
export {
  planLimits,
  checkWriteBucket,
  mintPlan,
  withConsentNote,
  confirmWrite,
  runPlanGuards,
} from './publish-plan.js';
export { fileChangedError } from '../mcp/errors.js';

import {
  type IntentSource,
  mintAttemptId,
  appendIntent,
  journalTimestamp,
  titleExcerpt,
  type OutcomeRecord,
  appendOutcome,
} from '../mcp/journal.js';
import type { ToolResult, Hint, ToolError } from '../mcp/result.js';
import {
  type AppliedData,
  signalOpt,
  type SourceBlock,
  writeIdentity,
} from './publish-preview.js';
import type { ToolCtx } from '../mcp/define.js';
import {
  releaseInFlight,
  inFlightKey,
  checkWriteBucket,
  confirmWrite,
  withConsentNote,
  runPlanGuards,
} from './publish-plan.js';
import { journalOptions, pollPublishStatus, failRecovery } from './publish.js';
import {
  journalUnavailableNote,
  userActionHint,
  networkAmbiguousError,
  uploadInterruptedError,
  networkUnsentError,
  pollHint,
  stillProcessingAfterApplyHint,
  localRefusal,
  draftInboxHint,
} from './publish-errors.js';
import { isTikTokError } from '../core/errors.js';
import { publishToolError, invalidParamsError } from '../mcp/errors.js';
import type { schedulePlanned, ScheduledData } from './schedule.js';
import { type CreatorInfo, getCreatorInfo } from '../api/publish.js';
import type { PlanExpectation } from '../mcp/plan-store.js';
import { planBinding } from '../mcp/plan.js';
import { consentDetails } from '../mcp/consent.js';

/**
 * The first status a successful init implies, before anything is polled.
 * `PULL_FROM_URL` means TikTok fetches the bytes itself, so the first state is
 * the download one; `FILE_UPLOAD` has already moved them, so it is processing.
 */
export function initialStatus(source: IntentSource): string {
  return source === 'FILE_UPLOAD' ? 'PROCESSING_UPLOAD' : 'PROCESSING_DOWNLOAD';
}

// ---------------------------------------------------------------------------
// Dispatch (TOOLS.md § 2.6.3 steps 8–9)
// ---------------------------------------------------------------------------

/** Where the bytes stand when a dispatch fails — for `upload_interrupted`. */
export interface ChunkPosition {
  chunk: number;
  total: number;
}

/**
 * What a sender reports once its init has returned and more can still fail:
 * the `publish_id` TikTok minted and where the bytes stand at any later moment.
 */
export interface InitialisedUpload {
  publishId: string;
  position: () => ChunkPosition;
}

export interface DispatchOptions {
  toolName: string;
  /** Journalled `mode` — the resolved upstream `post_mode` (§ 2.6.2). */
  mode: string;
  source: IntentSource;
  /**
   * What the journal line's `title_excerpt` is cut from — a human reading the
   * journal, not the duplicate guard, which matches on `digest`. `''` for the
   * video draft, which carries no title; the photo tools pass their title and
   * description joined.
   */
  title: string;
  digest: string;
  /** `''` only under `TT_WRITE_MODE=apply` with no token — an honest record. */
  planId: string;
  openId: string;
  /**
   * The upstream half. Calls `report` the moment an init returns a `publish_id`
   * that a later step can still fail behind — the chunk upload — which is what
   * lets that failure be classified as `upload_failed` (the post exists) rather
   * than `error` (it does not). A sender whose init is its last throwable step
   * has nothing to report: its `publish_id` is the resolved value, and every
   * failure it can raise is honestly pre-init.
   */
  send: (report: (started: InitialisedUpload) => void) => Promise<string>;
}

/**
 * A dispatch that reached TikTok, as a type that says so.
 *
 * `ok` and `data` are declared independently on {@link ToolResult} — honestly,
 * because the tools that answer with a refusal carry neither — but
 * {@link dispatchWrite} decides the two together: its one success branch is the
 * only place a dispatch builds a result with `data`, and every failure branch
 * builds one without. Narrowing the *return type* is what lets its callers read
 * that pairing off the type instead of re-checking a state no dispatch can
 * produce; it is the same move `MappedToolError` makes in `mcp/errors.ts`, for
 * the same reason, and it stays local to the one function that guarantees it.
 */
export type AppliedResult = ToolResult<AppliedData> & { ok: true; data: AppliedData };

/** The other half of a dispatch: an `error`, and never a payload. */
export type FailedDispatch = ToolResult<AppliedData> & { ok: false; data?: undefined };

/** What {@link dispatchWrite} answers — one of the two, never a mix. */
export type DispatchResult = AppliedResult | FailedDispatch;

/**
 * What {@link waitIfAsked} answers: the same two halves, with `hints` promoted
 * to required on the applied one. Every exit that returns an applied result
 * unshifts a hint onto whatever the dispatch left, so "an applied result has
 * hints" is a guarantee of that function rather than of the envelope — and
 * stating it here is what lets the two draft handlers prepend their inbox hint
 * without a fallback for a state no execution reaches.
 */
export type WaitedResult = (AppliedResult & { hints: Hint[] }) | FailedDispatch;

/**
 * Everything after the plan has been consumed: journal, dispatch, journal.
 *
 * Split out because from here on a failure is no longer "nothing happened" —
 * the record on disk is the only thing that can tell a user which.
 */
export async function dispatchWrite(
  ctx: ToolCtx,
  opts: DispatchOptions,
): Promise<DispatchResult> {
  try {
    return await dispatchRegistered(ctx, opts);
  } finally {
    releaseInFlight(ctx, inFlightKey(ctx.api.profile, opts.digest));
  }
}

async function dispatchRegistered(
  ctx: ToolCtx,
  opts: DispatchOptions,
): Promise<DispatchResult> {
  const { api } = ctx;
  const journal = journalOptions(ctx);
  const attemptId = mintAttemptId(api.clock);

  // Step 8.
  const intent = await appendIntent(
    {
      v: 1,
      type: 'intent',
      attempt_id: attemptId,
      ts: journalTimestamp(api.clock),
      tool: opts.toolName,
      profile: api.profile,
      open_id: opts.openId,
      plan_id: opts.planId,
      payload_digest: opts.digest,
      title_excerpt: titleExcerpt(opts.title),
      source: opts.source,
      mode: opts.mode,
    },
    journal,
  );

  const writeOutcome = async (
    rec: Omit<OutcomeRecord, 'v' | 'type' | 'attempt_id' | 'ts'>,
  ) =>
    await appendOutcome(
      {
        v: 1,
        type: 'outcome',
        attempt_id: attemptId,
        ts: journalTimestamp(api.clock),
        ...rec,
      },
      journal,
    );

  // Step 9. `initialised` is the whole classification: set by `report`, it says
  // an attempt exists upstream regardless of what failed afterwards, and where
  // its bytes stand.
  let initialised: InitialisedUpload | undefined;
  // A signal that fired before the send is one no request ever carried live:
  // `core/http` refuses an aborted signal before `fetch`, so what that abort
  // unwinds provably never left the process.
  const cancelledBeforeSend = ctx.signal?.aborted === true;
  try {
    const publishId = await opts.send((started) => {
      initialised = started;
    });
    const recorded =
      intent.ok && (await writeOutcome({ result: 'ok', publish_id: publishId })).ok;
    const result: AppliedResult = {
      ok: true,
      data: {
        mode: 'applied',
        publish_id: publishId,
        status: initialStatus(opts.source),
        journal: recorded ? 'recorded' : 'unavailable',
      },
    };
    if (!recorded) {
      result.journal = 'unavailable';
      result.hints = [journalUnavailableNote(publishId)];
    }
    return result;
  } catch (cause) {
    const aborted = !cancelledBeforeSend && callerAborted(ctx, cause);
    const failure = classifyDispatch(cause, initialised, aborted);
    // Short-circuited on purpose: an outcome whose intent never reached the disk
    // is an orphan the reader drops anyway (§ 8.3).
    const recorded = intent.ok && (await writeOutcome(failure.outcome)).ok;
    const failed: FailedDispatch = { ok: false, error: failure.error };
    // A `user_action` names the step that unblocks *this* call (§ 5.1). Past an
    // init there is nothing left to unblock: the attempt exists upstream, the
    // journal says `upload_failed` (CC-B4) and the next step is
    // `tiktok_get_publish_status`, not a human. Only the pre-init branch —
    // TikTok refusing the pull outright — earns one.
    const step =
      initialised === undefined
        ? userActionHint(failure.error, opts.toolName)
        : undefined;
    // Most-actionable-first (§ 5.2 rule 4): the step that fixes the call, then
    // the caveat about the duplicate guard.
    const hints: Hint[] = step === undefined ? [] : [step];
    if (!recorded) {
      failed.journal = 'unavailable';
      hints.push(journalUnavailableNote(initialised?.publishId));
    }
    if (hints.length > 0) failed.hints = hints;
    return failed;
  }
}

/**
 * Did this failure come from the caller cancelling rather than from TikTok?
 *
 * The transport rethrows a caller abort verbatim — the signal's own reason, not
 * a `TikTokError` (CC-G4) — so "the signal fired and what unwound is not one of
 * ours" is the test. A `TikTokError` that lands after a late cancel is still
 * TikTok's verdict and keeps its own classification. The caller only asks this
 * of a signal that was live when the send began.
 */
function callerAborted(ctx: ToolCtx, cause: unknown): boolean {
  return ctx.signal?.aborted === true && !isTikTokError(cause);
}

/**
 * A dispatch failure, as the error the caller sees and the line the journal
 * keeps.
 *
 * A caller abort is the one failure that says nothing about what TikTok saw:
 * the init or the last chunk may have left before the cancel and completed
 * anyway (CC-G4). It is `send_ambiguous` on either side of the init — never
 * `error` or `upload_failed`, the two outcomes the duplicate guard lets
 * through, because a retry after a cancel is exactly the one that posts twice.
 *
 * The dividing line is whether an init already returned a `publish_id`. Before
 * it, `retryClass: "init"` has turned every ambiguous transport failure into
 * `network_ambiguous`, and any remaining `network` failure provably never left
 * the process, so it is `network_unsent`. After it, the attempt exists upstream
 * whatever happened to the bytes — the outcome is `upload_failed`, never
 * `error`, which a reader would take as "nothing was created" (CC-B4).
 */
function classifyDispatch(
  cause: unknown,
  initialised: InitialisedUpload | undefined,
  aborted: boolean,
): {
  error: ToolError;
  outcome: Omit<OutcomeRecord, 'v' | 'type' | 'attempt_id' | 'ts'>;
} {
  if (initialised !== undefined) {
    // Only a sender with chunks still to send reports at all — the URL branch
    // of `videoSender` and `photoSender` resolve straight out of their init —
    // so an initialised failure always has a position to name.
    const at = initialised.position();
    // A caller abort, or a final chunk whose answer never came: either way the
    // upload may have completed, and TikTok posts what completes.
    if (aborted || (isTikTokError(cause) && cause.code === 'network_ambiguous')) {
      return {
        error: networkAmbiguousError(initialised.publishId),
        outcome: {
          result: 'send_ambiguous',
          publish_id: initialised.publishId,
          error_code: 'network_ambiguous',
          chunk: at.chunk,
        },
      };
    }
    if (isTikTokError(cause) && cause.code === 'upload_interrupted') {
      return {
        error: uploadInterruptedError(
          initialised.publishId,
          at.chunk,
          at.total,
          cause.message,
        ),
        outcome: {
          result: 'upload_failed',
          publish_id: initialised.publishId,
          error_code: 'upload_interrupted',
          chunk: at.chunk,
        },
      };
    }
    // Everything else that can fail after the init — the re-stat, the upload
    // host's own refusals, an unexpected throw — left the same trace: TikTok
    // minted the `publish_id`, so the attempt exists and only the bytes are
    // missing. `error` is the journal's word for "nothing was created", and a
    // reader who believes it posts a second time.
    const error = publishToolError(cause);
    return {
      error,
      outcome: {
        result: 'upload_failed',
        publish_id: initialised.publishId,
        error_code: error.code,
        chunk: at.chunk,
      },
    };
  }

  if (aborted || (isTikTokError(cause) && cause.code === 'network_ambiguous')) {
    return {
      error: networkAmbiguousError(),
      outcome: { result: 'send_ambiguous', error_code: 'network_ambiguous' },
    };
  }
  const error =
    isTikTokError(cause) && cause.kind === 'network'
      ? networkUnsentError()
      : publishToolError(cause);
  return { error, outcome: { result: 'error', error_code: error.code } };
}

// ---------------------------------------------------------------------------
// wait_for_completion (TOOLS.md § 2.7)
// ---------------------------------------------------------------------------

/**
 * Attach the `poll` hint, optionally after waiting for a terminal status.
 *
 * Three rules from § 2.7, all of which say the same thing — an accepted post
 * stays accepted: a timeout is not an error, a status read that throws is not
 * an error, and neither downgrades `ok`. Both failure paths fall back to the
 * exact hint an immediate return would have carried.
 *
 * A dispatch that failed passes straight through: there is no `publish_id` to
 * poll for, and § 2.7 has nothing to say about a post that was never accepted.
 * {@link DispatchResult} is what makes that one check enough — it pairs `ok`
 * with `data`, so the applied half needs no second test for a payload, and
 * {@link WaitedResult} hands the caller back the hints this function always
 * attaches to it.
 */
export async function waitIfAsked(
  ctx: ToolCtx,
  result: DispatchResult,
  waitForCompletion: boolean,
): Promise<WaitedResult> {
  const { api } = ctx;
  if (!result.ok) return result;
  const data = result.data;

  const hints = result.hints ?? [];
  // One source for both poll hints: the status tool's own polling interval, so
  // a re-ask lands on the schedule `tiktok_get_publish_status` already keeps.
  const nextPollAt = (): string =>
    new Date(api.clock.now() + api.settings.statusPollIntervalMs).toISOString();
  const laterPoll = (): Hint => pollHint(data.publish_id, nextPollAt());

  if (!waitForCompletion) {
    hints.unshift(laterPoll());
    return { ...result, hints };
  }

  try {
    const polled = await pollPublishStatus(api, data.publish_id, {
      waitForCompletion: true,
      ...signalOpt(ctx),
    });
    data.status = polled.status.status;
    const [publicPostId] = polled.status.publicPostIds ?? [];
    if (publicPostId !== undefined) data.public_post_id = publicPostId;
    const failReason = polled.status.failReason;
    if (data.status === 'FAILED' && failReason !== undefined) {
      data.fail_reason = failReason;
      data.fail_recovery = failRecovery(failReason);
    }
    if (polled.timedOut) {
      hints.unshift(
        stillProcessingAfterApplyHint(
          data.publish_id,
          data.status,
          Math.round(api.settings.statusPollTimeoutMs / 1000),
          nextPollAt(),
        ),
      );
    }
  } catch {
    hints.unshift(laterPoll());
  }
  return { ...result, hints };
}

interface WriteSource {
  block: SourceBlock;
  intent: IntentSource;
  fileIdentity?: string;
}

interface WriteSpec {
  ctx: ToolCtx;
  args: Record<string, unknown> & {
    run_at?: string;
    force?: boolean;
    wait_for_completion?: boolean;
  };
  planId: string | undefined;
  toolName: string;
  title: string;
  action: string;
}

interface PreparedWrite {
  payload: Record<string, unknown>;
  send: DispatchOptions['send'];
  postInfo?: Record<string, unknown>;
}

type WriteHooks<S extends WriteSource> = {
  source: () =>
    | Promise<{ ok: true; value: S } | { ok: false; error: ToolError }>
    | { ok: true; value: S };
  schedule: typeof schedulePlanned;
} & (
  | {
      mode: 'DIRECT_POST';
      privacy: string | undefined;
      prepare: (source: S, creator: CreatorInfo, privacy: string) => PreparedWrite;
    }
  | {
      mode: 'MEDIA_UPLOAD';
      prepare: (source: S) => PreparedWrite;
    }
);

/** One apply order for direct posts and inbox drafts (TOOLS.md § 2.6.3). */
export async function executeWrite<S extends WriteSource>(
  spec: WriteSpec,
  hooks: WriteHooks<S>,
): Promise<ToolResult<AppliedData | ScheduledData>> {
  const { ctx, args, planId, toolName, title, action } = spec;
  // A queued request spends its rate token only when the runner dispatches.
  if (args.run_at === undefined) {
    const refused = checkWriteBucket(ctx);
    if (refused !== undefined) return refused;
  }
  const source = await hooks.source();
  if (!source.ok) return localRefusal(source.error, toolName);
  const { api } = ctx;
  let prepared: PreparedWrite;
  const openId = await writeIdentity(ctx);
  if (typeof openId !== 'string') return openId;
  try {
    // Upload-only grants need no creator-info scope.
    if (hooks.mode === 'DIRECT_POST') {
      const creator = await getCreatorInfo(api, signalOpt(ctx));
      if (hooks.privacy === undefined)
        return {
          ok: false,
          error: invalidParamsError(
            'privacy_level: required to post — call this tool without plan_id to see the options the account currently allows',
          ),
        };
      prepared = hooks.prepare(source.value, creator, hooks.privacy);
    } else {
      prepared = hooks.prepare(source.value);
    }
  } catch (cause) {
    return { ok: false, error: publishToolError(cause) };
  }
  const expectation: PlanExpectation = {
    ...planBinding(prepared.payload),
    profile: api.profile,
    openId,
    tool: toolName,
    fileIdentity: source.value.fileIdentity,
  };
  const declined = await confirmWrite(ctx, planId, expectation, {
    items: [
      {
        action,
        account: api.profile,
        text: title,
        details: consentDetails(source.value.block, prepared.postInfo),
        ...(hooks.mode === 'DIRECT_POST' ? { privacy: hooks.privacy } : {}),
      },
    ],
    runAt: args.run_at,
  });
  if (declined !== undefined) return declined;
  const publicPost =
    hooks.mode === 'DIRECT_POST' && hooks.privacy === 'PUBLIC_TO_EVERYONE';
  if (args.run_at !== undefined)
    return withConsentNote(
      ctx,
      planId,
      await hooks.schedule(ctx, {
        toolName,
        args,
        runAt: args.run_at,
        planId,
        expectation,
        title,
      }),
      publicPost,
    );
  const guard = await runPlanGuards(ctx, planId, expectation, args.force === true);
  if (guard !== undefined) return guard;
  const result = await dispatchWrite(ctx, {
    toolName,
    mode: hooks.mode,
    source: source.value.intent,
    title,
    digest: expectation.digest,
    planId: planId ?? '',
    openId,
    send: prepared.send,
  });
  const waited = await waitIfAsked(ctx, result, args.wait_for_completion === true);
  if (hooks.mode === 'MEDIA_UPLOAD' && waited.ok && waited.data.status !== 'FAILED') {
    waited.hints = [draftInboxHint(), ...waited.hints];
  }
  return withConsentNote(ctx, planId, waited, publicPost);
}
