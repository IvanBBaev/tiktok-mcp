import type { ToolCtx } from '../mcp/define.js';
import {
  type PlanStoreOptions,
  type PlanLimits,
  type PlanExpectation,
  mintPlanId,
  storePlan,
  type ConsumeFailure,
  verifyPlan,
  consumePlan,
} from '../mcp/plan-store.js';
import {
  type RateLimitRefusal,
  publishRateLimits,
  localRateLimitedError,
  localRateLimitedHint,
  peekPublishToken,
  planExpiresAt,
  approvalRequiredHint,
  planFailureError,
  takePublishToken,
} from '../mcp/plan.js';
import { type ToolResult, type Hint, MAX_HINTS, type ToolError } from '../mcp/result.js';
import { fileChangedError } from '../mcp/errors.js';
import { APPLY_AUDIT_NOTICE } from '../core/settings.js';
import {
  type ConsentRequest,
  consentUnavailableError,
  type ConsentAnswer,
  consentCancelledError,
  consentDeclinedError,
} from '../mcp/consent.js';
import { inFlightDuplicateError, possibleDuplicateError } from './publish-errors.js';
import { checkDuplicate } from '../mcp/journal.js';
import { journalOptions } from './publish.js';

export function planLimits(ctx: ToolCtx): PlanStoreOptions {
  const limits: PlanLimits = {
    planTtlS: ctx.api.settings.planTtlS,
    planMaxOutstanding: ctx.api.settings.planMaxOutstanding,
  };
  return { limits };
}

// ---------------------------------------------------------------------------
// Plan lifecycle (TOOLS.md § 2.6)
// ---------------------------------------------------------------------------

/** A refusal in the shape § 2.8 owes the caller: the error plus its `wait` hint. */
function rateRefused(ctx: ToolCtx, refusal: RateLimitRefusal): ToolResult<never> {
  const limits = publishRateLimits(ctx.api.settings);
  return {
    ok: false,
    error: localRateLimitedError(refusal, limits),
    hints: [localRateLimitedHint(refusal)],
  };
}

/**
 * Step 2 of § 2.6.3: an empty bucket refuses here, before any network call.
 *
 * A check rather than a take, because the token belongs to an init that is
 * about to happen. Taking it this early charged the account's publish budget
 * for calls that never reached TikTok at all — a mistyped `plan_id`, an expired
 * one, a duplicate — and the caller's only way to get it back was to wait out a
 * refill interval for a request that was never sent. {@link runPlanGuards}
 * takes it at step 7 instead.
 */
export function checkWriteBucket(ctx: ToolCtx): ToolResult<never> | undefined {
  const refusal = peekPublishToken(
    ctx.state,
    ctx.api.profile,
    ctx.api.clock,
    publishRateLimits(ctx.api.settings),
  );
  return refusal === undefined ? undefined : rateRefused(ctx, refusal);
}

/** Mint and store the preview's token. Returns what the preview must echo. */
export function mintPlan(
  ctx: ToolCtx,
  toolName: string,
  binding: string | Pick<PlanExpectation, 'digest' | 'fieldDigests'>,
  openId: string,
  fileIdentity?: string,
): { planId: string; expiresAt: string; hint: Hint } {
  const createdAt = ctx.api.clock.now();
  const planId = mintPlanId();
  storePlan(
    ctx.state,
    planId,
    {
      digest: typeof binding === 'string' ? binding : binding.digest,
      ...(typeof binding !== 'string' && binding.fieldDigests
        ? { fieldDigests: binding.fieldDigests }
        : {}),
      profile: ctx.api.profile,
      openId,
      tool: toolName,
      createdAt,
      used: false,
      fileIdentity,
    },
    planLimits(ctx),
  );
  const expiresAt = planExpiresAt(createdAt, ctx.api.settings.planTtlS);
  return { planId, expiresAt, hint: approvalRequiredHint(planId, expiresAt) };
}

/**
 * Payloads with a dispatch in progress in this runtime, keyed by profile and
 * digest, with how many dispatches hold each.
 *
 * The journal guard cannot see these: two applies of *different* plans for the
 * same payload can both read the journal before either has appended its
 * intent. The entry is taken before the journal read and held across it, and
 * callers go straight from {@link runPlanGuards} into
 * {@link dispatchWrite}, which releases the entry once it settles.
 */
export function inFlightKey(profile: string, digest: string): string {
  return `${profile}\u0000${digest}`;
}

/** Only reached for a key {@link runPlanGuards} registered, so it is present. */
export function releaseInFlight(ctx: ToolCtx, key: string): void {
  const { inFlight } = ctx.state;
  const held = inFlight.get(key) as number;
  if (held === 1) inFlight.delete(key);
  else inFlight.set(key, held - 1);
}

/** A plan refusal as the caller sees it — the file's own text for CC-D3. */
function planRefused(
  ctx: ToolCtx,
  reason: ConsumeFailure,
  differingFields?: readonly string[],
): ToolResult<never> {
  const error =
    reason === 'file_changed'
      ? fileChangedError()
      : planFailureError(reason, ctx.api.settings.planTtlS, differingFields);
  return { ok: false, error };
}

// A full draft result already has inbox, polling and journal guidance.
// Keep all three and combine the two notes in that case.
export function withConsentNote<T>(
  ctx: ToolCtx,
  planId: string | undefined,
  result: ToolResult<T>,
  publicPost = false,
): ToolResult<T> {
  if (
    !result.ok ||
    ctx.consented === true ||
    (planId !== undefined && ctx.confirm !== undefined)
  )
    return result;
  const consentNote: Hint = {
    type: 'note',
    text:
      'No confirmation dialog was shown for this write.' +
      (publicPost && ctx.api.settings.writeMode === 'apply'
        ? ' ' + APPLY_AUDIT_NOTICE
        : ''),
  };
  const existing = result.hints ?? [];
  if (existing.length >= MAX_HINTS) {
    const note = existing.find((hint) => hint.type === 'note');
    if (note !== undefined) note.text += ' ' + consentNote.text;
  } else {
    result.hints = [...existing, consentNote];
  }
  return result;
}

/**
 * The human checkpoint of § 2.6.6, between step 4 and step 5: an apply that
 * carries a `plan_id` asks the user through the client's consent dialog before
 * anything else happens to the plan.
 *
 * The plan is verified first, so nobody is asked about a token that would be
 * refused anyway, and nothing is spent while the dialog is open: the later
 * steps re-verify, which also catches a plan that expired while the user read.
 * A "no" voids the plan on the spot, so an injected retry cannot reuse it; a
 * dismissed dialog leaves it valid, because nobody said no.
 *
 * Skipped when there is no plan (`TT_WRITE_MODE=apply`), when consent was
 * already given upstream (a batch item, a queued entry), and — unless
 * `TT_ELICITATION=required` — when the client cannot show the dialog, which
 * leaves `plan_id` as the floor it always was.
 */
export async function confirmWrite(
  ctx: ToolCtx,
  planId: string | undefined,
  expectation: PlanExpectation,
  request: ConsentRequest,
): Promise<ToolResult<never> | undefined> {
  if (planId === undefined || ctx.consented === true) return undefined;
  const { api } = ctx;
  const failed = (error: ToolError): ToolResult<never> => ({ ok: false, error });

  if (ctx.confirm === undefined) {
    return api.settings.elicitation === 'required'
      ? failed(consentUnavailableError('unsupported'))
      : undefined;
  }

  const verdict = verifyPlan(ctx.state, planId, expectation, api.clock, planLimits(ctx));
  if (!verdict.ok) return planRefused(ctx, verdict.reason, verdict.differingFields);

  let answer: ConsentAnswer;
  try {
    answer = await ctx.confirm(request);
  } catch (cause) {
    if (ctx.signal?.aborted === true) return failed(consentCancelledError());
    ctx.log.warn('consent dialog failed', { reason: String(cause) });
    return failed(consentUnavailableError('failed'));
  }
  if (answer === 'approved') return undefined;
  if (answer === 'cancelled') return failed(consentCancelledError());
  // Voided, not merely refused: the same plan_id must not apply after a "no".
  consumePlan(ctx.state, planId, expectation, api.clock, planLimits(ctx));
  return failed(consentDeclinedError());
}

/**
 * Steps 5, 6 and 7 of § 2.6.3, in the one order that is safe.
 *
 * `verifyPlan` proves the token without spending it, the duplicate guard's file
 * read sits between the two calls so a refusal leaves the same `plan_id`
 * appliable with `force: true`, and `consumePlan` re-checks under the same
 * expectation because that file read gave a concurrent apply a window to win.
 *
 * The rate token is spent last, once the plan is. The bucket is peeked first,
 * so a concurrent apply that emptied it since step 2 is refused with the plan
 * still unspent and the same `plan_id` applies after the wait; the plan is
 * consumed next, so a plan lost in the window above costs no token; and only
 * then is the token taken. Nothing yields from the peek to the take and a
 * bucket only gains tokens while nobody spends, so the take cannot refuse what
 * the peek allowed — the token is charged only for a call that goes on to
 * dispatch an init.
 *
 * The in-flight entry is taken before the file read and held across it, so a
 * second identical apply arriving during the read is refused as in flight
 * instead of passing the journal check alongside the first; every refusal from
 * there on hands the entry back.
 */
export async function runPlanGuards(
  ctx: ToolCtx,
  planId: string | undefined,
  expectation: PlanExpectation,
  force: boolean,
): Promise<ToolResult<never> | undefined> {
  const { api } = ctx;
  const failed = (error: ToolError): ToolResult<never> => ({ ok: false, error });

  if (planId !== undefined) {
    const verdict = verifyPlan(
      ctx.state,
      planId,
      expectation,
      api.clock,
      planLimits(ctx),
    );
    if (!verdict.ok) return planRefused(ctx, verdict.reason, verdict.differingFields);
  }

  const { inFlight } = ctx.state;
  const key = inFlightKey(api.profile, expectation.digest);
  if (!force && inFlight.has(key)) return failed(inFlightDuplicateError(api.profile));
  // Registered before the journal read, not after it: a dispatch for the same
  // payload that appended its intent, posted and settled while that read was
  // pending would otherwise be invisible to both checks. Registered even under
  // `force`: a forced apply is still a dispatch that an unforced one for the
  // same payload must not race. Every refusal below hands the entry back.
  inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
  const refused = (result: ToolResult<never>): ToolResult<never> => {
    releaseInFlight(ctx, key);
    return result;
  };

  // A throw past this point must hand the entry back too, or the payload stays
  // "in flight" for the life of the runtime.
  try {
    if (!force) {
      // Per profile: the same video on two accounts is two posts, not one twice.
      // Never rejects: an unreadable journal is logged and lets the publish through.
      const duplicate = await checkDuplicate(
        expectation.digest,
        api.profile,
        api.clock,
        journalOptions(ctx),
      );
      if (duplicate.duplicate && duplicate.matched !== undefined) {
        return refused(
          failed(possibleDuplicateError(duplicate.matched.profile, duplicate.matched)),
        );
      }
    }

    // No `await` from here to the return below.
    const rates = publishRateLimits(api.settings);
    const refusal = peekPublishToken(ctx.state, api.profile, api.clock, rates);
    if (refusal !== undefined) return refused(rateRefused(ctx, refusal));

    if (planId !== undefined) {
      const consumed = consumePlan(
        ctx.state,
        planId,
        expectation,
        api.clock,
        planLimits(ctx),
      );
      if (!consumed.ok)
        return refused(planRefused(ctx, consumed.reason, consumed.differingFields));
    }

    // Cannot refuse — see above — so its verdict is not re-read.
    takePublishToken(ctx.state, api.profile, api.clock, rates);
    return undefined;
  } catch (error) {
    releaseInFlight(ctx, key);
    throw error;
  }
}
