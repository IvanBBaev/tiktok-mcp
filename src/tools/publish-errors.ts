import {
  type ToolError,
  hintToken,
  type Hint,
  quotedHintToken,
  hintEnum,
  type ToolResult,
} from '../mcp/result.js';
import type { JournalAttempt, FoldedOutcome } from '../mcp/journal.js';
import { PUBLISH_STATUSES, PRIVACY_LEVELS } from '../api/publish.js';

// ---------------------------------------------------------------------------
// Write-only catalog entries (TOOLS.md § 3.0)
// ---------------------------------------------------------------------------

/**
 * `url_prefix_unverified`. Carries the field name because the photo tools raise
 * the same code for `photo_urls[i]`, and "which URL" is the first thing the
 * caller needs.
 *
 * The catalog text offers `source: "file"` as the way out. That sentence is
 * omitted for photos on purpose: the photo endpoints have no upload at all
 * (§ 3.12), so pointing a caller at a branch that does not exist would cost a
 * round of wrong advice.
 */
export function urlPrefixUnverifiedError(
  field: string,
  fileAlternative = true,
): ToolError {
  const alternative = fileAlternative
    ? 'Use source "file" for local video files, or ask the user to host the media under a ' +
      'verified prefix.'
    : 'Ask the user to host the media under a verified prefix.';
  return {
    code: 'url_prefix_unverified',
    message:
      `${field} does not match any verified URL prefix configured in TT_VERIFIED_URL_PREFIXES. ` +
      'TikTok only pulls media from domains its developer verified in the TikTok developer ' +
      `portal — this is a platform rule, not a server setting. ${alternative} ` +
      'No request was sent.',
    retryable: false,
    details: { field },
  };
}

/**
 * `network_unsent` — the safe half of the network taxonomy. `core/http` never
 * mints this: with `retryClass: "init"` it cannot tell an unsent request from a
 * delivered one, so it always errs toward `network_ambiguous`. The code exists
 * for the failures the tools *can* prove were never dispatched.
 */
export function networkUnsentError(): ToolError {
  return {
    code: 'network_unsent',
    message:
      'The network failed before the publish request was sent — TikTok received nothing and no ' +
      "post was created (journal outcome 'error'). When the connection recovers, generate a " +
      'fresh preview and apply with the new plan_id.',
    retryable: false,
  };
}

/**
 * `network_ambiguous` — the post MAY exist. Never auto-retry through this.
 *
 * `publishId` is set only for a caller abort that landed after the init: the
 * attempt then provably exists upstream, and whether its last bytes arrived is
 * exactly what nobody knows. The id is upstream-originated, so it rides in
 * `details` only and the message stays the one text every ambiguous send gets.
 */
export function networkAmbiguousError(publishId?: string): ToolError {
  return {
    code: 'network_ambiguous',
    message:
      'The network failed after the publish request may already have been sent — the post MAY ' +
      'exist upstream. Do NOT apply again. Check tiktok_list_publish_journal (the latest entry ' +
      "will show outcome 'unknown') and tiktok_get_publish_status or tiktok_list_videos first; " +
      'retry only if no post exists, with a fresh preview.',
    retryable: false,
    ...(publishId === undefined ? {} : { details: { publish_id: publishId } }),
  };
}

/**
 * `upload_interrupted` (§ 3.0). The init succeeded, so a `publish_id` exists and
 * the caller must be told which one — the recovery is "check that id, then start
 * a NEW attempt", never a resume and never an automatic re-init (CC-D5).
 *
 * The id TikTok minted is upstream-originated, and this message is read as an
 * instruction ("check this id"), so § 3.0 "Upstream values in error and recovery
 * text" applies: it is inlined only as an opaque token, in both of its
 * grammatical slots, and `details.publish_id` keeps the raw value regardless.
 * `detail` — the transport cause — is upstream free text and never enters the
 * sentence at all; it lives in `details.reason`.
 */
export function uploadInterruptedError(
  publishId: string,
  chunk: number,
  total: number,
  detail: string,
): ToolError {
  const id = hintToken(publishId);
  const minted =
    id === undefined ? 'the publish_id is in details.publish_id' : `publish_id ${id}`;
  const check = id ?? 'that publish_id';
  return {
    code: 'upload_interrupted',
    message:
      `Upload failed at chunk ${String(chunk)}/${String(total)} after automatic retries ` +
      `(${minted}). The upload cannot be resumed; TikTok will expire this ` +
      `attempt on its own. Check tiktok_get_publish_status for ${check}; if the user ` +
      'still wants the post, generate a fresh preview and apply again — that creates a NEW ' +
      'publish attempt.',
    retryable: false,
    details: { publish_id: publishId, chunk, total_chunks: total, reason: detail },
  };
}

/**
 * `possible_duplicate` (§ 2.6.5). The persisted `send_ambiguous` is presented as
 * `unknown`, the same read-side vocabulary `tiktok_list_publish_journal` uses —
 * the advice is identical either way.
 *
 * The message names the whole payload as the discriminator because that is what
 * the guard matches (`payload_digest`, § 2.6.5). Naming the title instead was
 * wrong for all four tools — the video draft has no title — and it pointed at the
 * wrong recovery: a caption edit already makes this a different attempt, so a
 * caller who "fixed" the title would post twice.
 *
 * `profile` is server configuration and `matched.ts` is a timestamp this server
 * wrote, so both are server-owned text. `matched.publish_id` is not: it is the
 * id TikTok minted, replayed out of the journal, so § 3.0 "Upstream values in
 * error and recovery text" admits it only as an opaque token. A value that is
 * not one drops the clause exactly as an absent id already does, and
 * `details.publish_id` still carries it.
 */
export function possibleDuplicateError(
  profile: string,
  matched: JournalAttempt,
): ToolError {
  const outcome: FoldedOutcome = matched.outcome === 'ok' ? 'ok' : 'unknown';
  const named = hintToken(matched.publish_id);
  const publishId = named === undefined ? '' : `, publish_id ${named}`;
  return {
    code: 'possible_duplicate',
    message:
      `A publish attempt with an identical payload (same media, text and settings — the guard ` +
      `matches the whole resolved request, not any single field) on account '${profile}' was ` +
      `journaled at ${matched.ts} with outcome '${outcome}'${publishId}. ` +
      `Verify with tiktok_get_publish_status and ` +
      'tiktok_list_publish_journal that no post was created. Only if confirmed, re-preview and ' +
      'apply with force: true.',
    retryable: false,
    details: {
      attempt_id: matched.attempt_id,
      journaled_at: matched.ts,
      outcome,
      ...(matched.publish_id === undefined ? {} : { publish_id: matched.publish_id }),
    },
  };
}

// ---------------------------------------------------------------------------
// Hints (TOOLS.md § 5)
// ---------------------------------------------------------------------------

/**
 * The `poll` hint every apply carries when it did not wait (§ 2.7).
 *
 * The id is quoted through {@link quotedHintToken}: § 5.2 rule 3 admits it into
 * the text only as an opaque identifier, and only when it still looks like one.
 * The unfiltered value always ships in the `publish_id` field beside the text.
 */
export function pollHint(publishId: string, pollAfter: string): Hint {
  return {
    type: 'poll',
    tool: 'tiktok_get_publish_status',
    publish_id: publishId,
    poll_after: pollAfter,
    text:
      `The upload was accepted. Processing can take a few minutes. Call tiktok_get_publish_status with ` +
      `${quotedHintToken('publish_id', publishId)} after ${pollAfter} to confirm it went ` +
      'live. Do not post again.',
  };
}

/**
 * A `wait_for_completion` poll that ran out of time — success, not failure.
 *
 * A `poll` hint carries an absolute `poll_after` (§ 2.7), and this one is no
 * exception: without it the model is told to poll again with nothing to say
 * when, which on a post that just failed to settle within the whole budget is
 * an invitation to hammer the status endpoint.
 */
export function stillProcessingAfterApplyHint(
  publishId: string,
  status: string,
  timeoutS: number,
  pollAfter: string,
): Hint {
  const known = hintEnum(status, PUBLISH_STATUSES) ?? 'processing';
  return {
    type: 'poll',
    tool: 'tiktok_get_publish_status',
    publish_id: publishId,
    poll_after: pollAfter,
    text:
      `Still ${known} after ${String(timeoutS)} s. Processing can take a few minutes. Call ` +
      `tiktok_get_publish_status with ${quotedHintToken('publish_id', publishId)} after ` +
      `${pollAfter}; do not re-post.`,
  };
}

/**
 * The journal could not be written. Never a publish failure — always a warning.
 *
 * A `note` carries no structured fields (§ 5.1), so an id that fails the § 5.2
 * rule 3 shape check simply leaves the text; it is still in `data.publish_id`
 * on the very same result, and the fallback sentence sends the model to the
 * two tools that can find the post without it.
 */
export function journalUnavailableNote(publishId: string | undefined): Hint {
  const id = quotedHintToken('publish_id', publishId);
  const where =
    publishId === undefined || id.startsWith('this')
      ? 'Check tiktok_get_publish_status and tiktok_list_videos before any retry.'
      : `Note ${id} and verify with tiktok_get_publish_status before any retry.`;
  return {
    type: 'note',
    text:
      'This attempt could not be written to the publish journal, so the duplicate guard cannot ' +
      `see it. ${where}`,
  };
}

/**
 * `mode: "plan_incomplete"` — say what is missing and who has to decide it.
 *
 * `creator_info` is only checked for an array of strings upstream, so the text
 * lists this server's own `PRIVACY_LEVELS` literals *selected by* what arrived
 * (§ 5.2 rule 3), not the arrived strings. Anything unrecognized — or an empty
 * list — is left to `data.creator.privacy_level_options`, which the same result
 * carries unfiltered.
 */
export function choosePrivacyHint(toolName: string, options: readonly string[]): Hint {
  const known = PRIVACY_LEVELS.filter((level) => options.includes(level));
  const list =
    known.length > 0
      ? `one of ${known.join(', ')}`
      : 'one of the levels in data.creator.privacy_level_options';
  return {
    type: 'user_action',
    action: 'configure_server',
    text:
      'No plan_id was issued: privacy_level is required and has no default. Ask the user to ' +
      `choose ${list}, then call ${toolName} again with privacy_level set.`,
  };
}

/**
 * Every successful draft apply (§ 3.11, § 3.13). Verbatim from § 5.3, which is
 * the normative rendering — the § 3.11 prose says "Unfinished" where § 5.3 and
 * the tool description both say "Unopened"; two of three win.
 */
export function draftInboxHint(): Hint {
  return {
    type: 'user_action',
    action: 'open_tiktok_app',
    text:
      'Tell the user: open the TikTok app notification to edit and publish the draft. ' +
      'Unopened drafts expire.',
  };
}

/**
 * `file_outside_media_root` (§ 3.0, CC-D1/CC-D8). Verbatim from § 5.3.
 *
 * Neither branch is one the model can take: it cannot move a file and it
 * cannot re-configure the server, so § 5.1's test — "a step only the
 * human/operator can take *next*, before this call can proceed" — is met.
 * The resolved path and the configured root stay in `error.message`: § 5.2
 * rule 3 whitelists env-var *names* as server-owned template text, but a
 * filesystem path is not on that list.
 */
export function moveFileHint(toolName: string): Hint {
  return {
    type: 'user_action',
    action: 'move_file',
    text:
      'Only the user can move files: ask them to put the file inside the media root the error ' +
      'names, or to set TT_MEDIA_ROOT to a directory that contains it and restart the server. ' +
      `Then call ${toolName} again with the new file_path.`,
  };
}

/**
 * `url_prefix_unverified` (§ 3.0, CC-D10). Verbatim from § 5.3.
 *
 * Says nothing about `source: "file"` on purpose. That alternative exists for
 * two of the four write tools only (§ 3.12 photos have no upload path), it is
 * already in the catalog message for the two that have it, and a `user_action`
 * hint operationalizes the human branch — the one the model cannot resolve on
 * its own. § 5.2 rule 5 asks the hint not to contradict the error, not to
 * repeat all of it.
 */
export function hostMediaHint(toolName: string): Hint {
  return {
    type: 'user_action',
    action: 'host_media',
    text:
      'Only the user can change where media is hosted: ask them to serve it under a prefix ' +
      `listed in TT_VERIFIED_URL_PREFIXES, then call ${toolName} again with the new URL. ` +
      'Do not retry the same URL.',
  };
}

/**
 * The `user_action` a refusal earns, if any — the single place the mapping
 * from catalog code to operator step lives.
 *
 * Only codes whose recovery is a human step qualify. `file_not_found`,
 * `file_too_large` and friends are also non-retryable, but their recovery is
 * "ask for the right path" / "re-encode", which the error message already
 * states and which no vocabulary member names.
 *
 * Callers must not use this past an init: see {@link dispatchWrite}.
 */
export function userActionHint(error: ToolError, toolName: string): Hint | undefined {
  if (error.code === 'file_outside_media_root') return moveFileHint(toolName);
  if (error.code === 'url_prefix_unverified') return hostMediaHint(toolName);
  return undefined;
}

/**
 * A refusal in the shape § 5 owes the caller: the error, plus the operator
 * step that unblocks it when there is one.
 *
 * Used at every tool-layer site where a pre-network validation error becomes a
 * result. The error is raised deeper — `file_outside_media_root` in
 * `api/upload.ts`, which the layering forbids from importing `Hint` at all —
 * so the hint is attached here, keyed off the stable catalog code.
 */
export function localRefusal(error: ToolError, toolName: string): ToolResult<never> {
  const hint = userActionHint(error, toolName);
  return hint === undefined ? { ok: false, error } : { ok: false, error, hints: [hint] };
}

/** `possible_duplicate` for a payload whose dispatch has not settled yet. */
export function inFlightDuplicateError(profile: string): ToolError {
  return {
    code: 'possible_duplicate',
    message:
      `A publish attempt with an identical payload on account '${profile}' is being sent right ` +
      'now. Wait for it to finish, then check tiktok_list_publish_journal and ' +
      'tiktok_get_publish_status. Only if no post was created, re-preview and apply with ' +
      'force: true.',
    retryable: false,
    details: { in_flight: true },
  };
}
