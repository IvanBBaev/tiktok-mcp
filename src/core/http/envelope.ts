import {
  asRecord,
  asString,
  parseJsonBody,
  bodySnippet,
  cap,
  UPSTREAM_TEXT_MAX,
  upstreamText,
} from './helpers.js';
import type { RawResponse } from './transport.js';
import {
  type FailureContext,
  rateLimitFailure,
  initGatewayStatus,
  gatewayAmbiguousFailure,
  upstreamFailure,
  malformedDataFailure,
} from './errors.js';
import {
  type Outcome,
  parseRetryAfterMs,
  waitForAttempt,
  RETRY_AFTER_MAX_MS,
  isRetryableStatus,
} from './retry.js';

// ---------------------------------------------------------------------------
// ttRequest — the {data,error} envelope decoder
// ---------------------------------------------------------------------------

interface Envelope {
  readonly apiCode: string | undefined;
  readonly apiMessage: string | undefined;
  readonly logId: string | undefined;
  readonly hasData: boolean;
  readonly data: unknown;
}

function readEnvelope(record: Record<string, unknown>): Envelope {
  const error = asRecord(record['error']);
  // CC-B9: `log_id` may be missing anywhere it is normally expected.
  const logId = asString(error?.['log_id']) ?? asString(record['log_id']);
  return {
    apiCode: asString(error?.['code']),
    apiMessage: asString(error?.['message']),
    logId,
    hasData: 'data' in record,
    data: record['data'],
  };
}

export function decodeEnvelope<T>(raw: RawResponse, ctx: FailureContext): Outcome<T> {
  const retryAfterMs = parseRetryAfterMs(raw.headers.get('retry-after'), ctx.clock.now());
  const parsed = parseJsonBody(raw.bodyText);
  const classRetryable = ctx.retryClass !== 'init';
  const rateLimited = (apiCode?: string, logId?: string): Outcome<T> => {
    const waitMs =
      retryAfterMs ??
      waitForAttempt({
        attempt: 1,
        retryAfterMs: undefined,
        remainingBudgetMs: RETRY_AFTER_MAX_MS,
        random: () => 0,
      });
    return {
      ok: false,
      status: raw.status,
      retryAfterMs,
      retryable: classRetryable,
      error: rateLimitFailure({ status: raw.status, apiCode, logId, waitMs, ctx }),
    };
  };
  // CC-B8: a 429 is the rate limit whatever its body — an edge that answers
  // with an empty or HTML page still means "wait", not "upstream error".
  if (raw.status === 429 && (!parsed.ok || asRecord(parsed.value) === undefined)) {
    return rateLimited();
  }

  if (!parsed.ok) {
    if (!classRetryable && initGatewayStatus(raw.status)) {
      return gatewayAmbiguousFailure(raw.status, ctx);
    }
    // CC-B2: HTML/empty/truncated gateway body — never a JSON.parse crash.
    return {
      ok: false,
      status: raw.status,
      retryAfterMs,
      retryable: classRetryable && isRetryableStatus(raw.status),
      error: upstreamFailure({
        kind: 'api',
        message:
          `TikTok answered ${ctx.method} ${ctx.shownUrl} with HTTP ${raw.status} and a body that ` +
          `is not the documented JSON envelope: ${bodySnippet(raw.bodyText)}`,
        retryable: classRetryable && isRetryableStatus(raw.status),
        remediation:
          'Usually a gateway or proxy in front of TikTok. Retry later; if it persists, quote the HTTP status to TikTok support.',
      }),
    };
  }

  const record = asRecord(parsed.value);
  if (record === undefined) {
    if (!classRetryable && initGatewayStatus(raw.status)) {
      return gatewayAmbiguousFailure(raw.status, ctx);
    }
    return {
      ok: false,
      status: raw.status,
      retryAfterMs,
      retryable: classRetryable && isRetryableStatus(raw.status),
      error: upstreamFailure({
        kind: 'api',
        message:
          `TikTok answered ${ctx.method} ${ctx.shownUrl} with HTTP ${raw.status} and a JSON value ` +
          `that is not an object: ${bodySnippet(raw.bodyText)}`,
        retryable: classRetryable && isRetryableStatus(raw.status),
      }),
    };
  }

  const envelope = readEnvelope(record);

  // CC-B1: HTTP 200 is not success — `error.code === "ok"` is.
  const upstreamFailed = envelope.apiCode !== undefined && envelope.apiCode !== 'ok';
  if (!upstreamFailed && raw.status >= 200 && raw.status < 300) {
    if (envelope.hasData && asRecord(envelope.data) === undefined) {
      return malformedDataFailure(raw, ctx);
    }
    return { ok: true, value: (envelope.hasData ? envelope.data : parsed.value) as T };
  }

  if (raw.status === 429 || envelope.apiCode === 'rate_limit_exceeded') {
    return rateLimited(envelope.apiCode, envelope.logId);
  }

  if (!classRetryable && raw.status >= 500 && envelope.apiCode === undefined) {
    return gatewayAmbiguousFailure(raw.status, ctx);
  }

  const retryable =
    classRetryable &&
    (isRetryableStatus(raw.status) || envelope.apiCode === 'internal_error');
  const detail =
    envelope.apiMessage === undefined
      ? ''
      : ` — ${cap(envelope.apiMessage, UPSTREAM_TEXT_MAX)}`;
  return {
    ok: false,
    status: raw.status,
    retryAfterMs,
    retryable,
    error: upstreamFailure({
      kind: 'api',
      message:
        `TikTok returned an error for ${ctx.method} ${ctx.shownUrl}: ` +
        `${upstreamText(envelope.apiCode) ?? `HTTP ${raw.status}`} (HTTP ${raw.status}, ` +
        `log_id ${upstreamText(envelope.logId) ?? 'absent'})${detail}`,
      retryable,
      ...(envelope.apiCode === undefined ? {} : { apiCode: envelope.apiCode }),
      ...(envelope.logId === undefined ? {} : { logId: envelope.logId }),
    }),
  };
}
