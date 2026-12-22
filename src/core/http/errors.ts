import { TikTokError, type ErrorKind } from '../errors.js';
import type { RetryClass } from '../http.js';
import type { Clock } from '../clock.js';
import type { Outcome } from './retry.js';
import type { RawResponse } from './transport.js';
import { bodySnippet } from './helpers.js';

// ---------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------

export function egressBlocked(reason: string, shownUrl: string): TikTokError {
  return new TikTokError({
    kind: 'validation',
    code: 'egress_blocked',
    message:
      `Blocked an outbound request that is not on this server's egress allowlist ` +
      `(${reason}): ${shownUrl}. No request was sent. This is a bug or an attack — ` +
      `the allowlist is a spec-level decision and is never widened at runtime.`,
    remediation:
      'Only https://open.tiktokapis.com, the documented upload hosts and https://www.tiktok.com/oembed are reachable. ' +
      'If TikTok started issuing a new upload host, the host pattern in docs/TIKTOK-API.md § 4.7 must be updated first.',
  });
}

export interface FailureContext {
  readonly oembed?: boolean;
  readonly retryClass: RetryClass;
  readonly shownUrl: string;
  readonly method: string;
  readonly clock: Clock;
  readonly timeoutMs: number;
  /**
   * A token-endpoint call: it shares the `init` semantics, but what may have
   * happened unseen is a token rotation, not a post — the publish journal has
   * nothing to say about it.
   */
  readonly oauth?: true;
}

const PUBLISH_RECONCILE =
  'Check the publish journal for an intent without an outcome and verify upstream state before creating a new attempt.';

const OAUTH_RECONCILE =
  'The token endpoint may have rotated the refresh token before the answer was lost. ' +
  'Try again; if TikTok then answers invalid_grant, run login for this profile.';

export function reconcileHint(ctx: FailureContext): string {
  return ctx.oauth === true ? OAUTH_RECONCILE : PUBLISH_RECONCILE;
}

/**
 * CC-B4/CC-B5: for an `init` the transport failure may have happened *after*
 * the request was written, so the upstream state is unknown and the call is
 * terminal with a reconciliation hint. Reads and chunks are replay-safe.
 */
export function transportFailure(cause: unknown, ctx: FailureContext): TikTokError {
  if (looksLikeRedirect(cause)) {
    // CC-B6: a redirect off the pinned origin is an egress violation, not a hop.
    return new TikTokError({
      kind: 'validation',
      code: 'egress_blocked',
      message:
        `TikTok answered ${ctx.method} ${ctx.shownUrl} with a redirect. Requests run with ` +
        `redirect: "error" — a redirect off the pinned origin is an egress violation and is ` +
        `never followed. No data was exchanged with the redirect target.`,
      cause,
    });
  }
  if (ctx.retryClass === 'init') {
    return new TikTokError({
      kind: 'network',
      code: 'network_ambiguous',
      message:
        `The connection to TikTok failed during ${ctx.method} ${ctx.shownUrl}. The request may ` +
        `already have been sent, so the outcome is unknown and it is NOT retried automatically.`,
      remediation: reconcileHint(ctx),
      cause,
    });
  }
  return new TikTokError({
    kind: 'network',
    code: 'network_error',
    message: `The connection to TikTok failed during ${ctx.method} ${ctx.shownUrl}.`,
    retryable: true,
    remediation: 'Check network connectivity and call again.',
    cause,
  });
}

export function timeoutFailure(ctx: FailureContext): TikTokError {
  if (ctx.retryClass === 'init') {
    // CC-B5: the init may have succeeded — same rule as CC-B4.
    return new TikTokError({
      kind: 'network',
      code: 'network_ambiguous',
      message:
        `${ctx.method} ${ctx.shownUrl} timed out after ${ctx.timeoutMs} ms. ` +
        `${ctx.oauth === true ? 'A token request' : 'A publish init'} that ` +
        `times out may still have been processed, so the outcome is unknown and it is NOT retried.`,
      remediation: reconcileHint(ctx),
    });
  }
  return new TikTokError({
    kind: 'network',
    code: 'timeout',
    message: `${ctx.method} ${ctx.shownUrl} timed out after ${ctx.timeoutMs} ms.`,
    retryable: true,
    remediation:
      'Call again; raise TT_TIMEOUT_MS (or TT_UPLOAD_TIMEOUT_MS for uploads) if this repeats on a healthy connection.',
  });
}

/**
 * A publish init answered by a gateway rather than TikTok — a 5xx without an
 * `error.code`, or any 2xx/5xx body that is not the JSON envelope — says
 * nothing about whether the backend created the task. Same rule as a timeout
 * (CC-B5): the outcome is unknown and the call is terminal.
 */
export function gatewayAmbiguousFailure(
  status: number,
  ctx: FailureContext,
): Outcome<never> {
  return {
    ok: false,
    status,
    retryAfterMs: undefined,
    retryable: false,
    error: new TikTokError({
      kind: 'network',
      code: 'network_ambiguous',
      message:
        `${ctx.method} ${ctx.shownUrl} answered HTTP ${status} without a TikTok error envelope. ` +
        `A publish init may still have been processed, so the outcome is unknown and it is NOT retried.`,
      remediation: PUBLISH_RECONCILE,
    }),
  };
}

/**
 * A success envelope whose `data` is `null`, a scalar or an array. Every
 * endpoint documents an object there, and handing the value on would crash the
 * reader on its first property. For an init that crash would journal `error`,
 * which the duplicate guard lets through, although TikTok said `ok` — so the
 * init reads it as ambiguous and never retries; any other call reads it as an
 * upstream shape change.
 */
export function malformedDataFailure(
  raw: RawResponse,
  ctx: FailureContext,
): Outcome<never> {
  const shape =
    `${ctx.method} ${ctx.shownUrl} answered HTTP ${raw.status} with error.code "ok" ` +
    `but a \`data\` that is not an object: ${bodySnippet(raw.bodyText)}`;
  if (ctx.retryClass === 'init') {
    return {
      ok: false,
      status: raw.status,
      retryAfterMs: undefined,
      retryable: false,
      error: new TikTokError({
        kind: 'network',
        code: 'network_ambiguous',
        message: `${shape}. A publish init may still have been accepted, so the outcome is unknown and it is NOT retried.`,
        remediation: PUBLISH_RECONCILE,
      }),
    };
  }
  return {
    ok: false,
    status: raw.status,
    retryAfterMs: undefined,
    retryable: false,
    error: upstreamFailure({
      kind: 'api',
      message: `TikTok returned an error: ${shape}. This is an upstream response-shape change, not a bad request.`,
      retryable: false,
      remediation: 'Retry later; if it persists, the endpoint contract has changed.',
    }),
  };
}

export function initGatewayStatus(status: number): boolean {
  return status >= 500 || (status >= 200 && status < 300);
}

/**
 * Undici surfaces a blocked redirect as a `TypeError: fetch failed` whose cause
 * mentions the redirect; the exact wording is not part of any contract, so the
 * chain is inspected defensively and a miss simply degrades to "network error".
 */
function looksLikeRedirect(cause: unknown): boolean {
  const seen: string[] = [];
  let current: unknown = cause;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    seen.push(current.message);
    const code: unknown = (current as { code?: unknown }).code;
    if (typeof code === 'string') seen.push(code);
    current = current.cause;
  }
  return seen.some((text) => /redirect/i.test(text));
}

export function rateLimitFailure(opts: {
  status: number;
  apiCode: string | undefined;
  logId: string | undefined;
  waitMs: number;
  ctx: FailureContext;
}): TikTokError {
  const { ctx } = opts;
  const terminal = ctx.retryClass === 'init';
  // CC-H2: the hint is an ISO-8601 UTC instant derived from the injected clock;
  // every comparison behind it stays numeric epoch milliseconds.
  const hint =
    `Wait until ${new Date(ctx.clock.now() + opts.waitMs).toISOString()} ` +
    `(${Math.ceil(opts.waitMs / 1000)} s) and call again. Do not retry earlier.`;
  return new TikTokError({
    kind: 'api',
    code: 'rate_limited',
    message: terminal
      ? `TikTok rate limit reached on a publish init (HTTP ${opts.status}). A publish init is ` +
        `never retried automatically — the upstream 6/min budget is shared across processes ` +
        `and a blind retry risks a duplicate post.`
      : `TikTok rate limit reached for this endpoint (HTTP ${opts.status}).`,
    retryable: !terminal,
    remediation: hint,
    ...(opts.apiCode === undefined ? {} : { apiCode: opts.apiCode }),
    ...(opts.logId === undefined ? {} : { logId: opts.logId }),
  });
}

export function upstreamFailure(opts: {
  kind: ErrorKind;
  message: string;
  retryable: boolean;
  apiCode?: string;
  logId?: string;
  remediation?: string;
}): TikTokError {
  return new TikTokError({
    kind: opts.kind,
    code: opts.kind === 'auth' ? 'oauth_error' : 'upstream_error',
    message: opts.message,
    retryable: opts.retryable,
    ...(opts.apiCode === undefined ? {} : { apiCode: opts.apiCode }),
    ...(opts.logId === undefined ? {} : { logId: opts.logId }),
    ...(opts.remediation === undefined ? {} : { remediation: opts.remediation }),
  });
}
