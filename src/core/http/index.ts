import type { HostConcurrency } from '../runtime-state.js';
import { TikTokError } from '../errors.js';
import type {
  TtRequestOptions,
  OauthRequestOptions,
  PutChunkOptions,
  ChunkPutResult,
} from '../http.js';
import { systemClock } from '../clock.js';
import { silentLogger } from '../log.js';
import {
  safeUrlText,
  asRecord,
  parseJsonBody,
  bodySnippet,
  asString,
  cap,
  UPSTREAM_TEXT_MAX,
  upstreamText,
} from './helpers.js';
import { guardUrl, guardOauthUrl } from './egress.js';
import { registerSecret } from '../redact.js';
import { type RequestSpec, performRequest, type RawResponse } from './transport.js';
import { type FailureContext, upstreamFailure } from './errors.js';
import { withRetries, outcomeFromThrow, parseRetryAfterMs } from './retry.js';
import { preflightDns } from './dns.js';
import { decodeEnvelope } from './envelope.js';

// ---------------------------------------------------------------------------
// documented defaults (mirrors of CONFIGURATION.md — never read from settings)
// ---------------------------------------------------------------------------

/** `TT_TIMEOUT_MS` default: per-request (per-attempt) timeout. */
const DEFAULT_TIMEOUT_MS = 30_000;

/** ARCHITECTURE § 6 retry matrix, `read` row: 3 attempts in total. */
const DEFAULT_READ_ATTEMPTS = 3;

/** `TT_CHUNK_RETRIES` default: attempts per chunk are `1 + this`. */
const DEFAULT_CHUNK_RETRIES = 3;

function positiveMs(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new TikTokError({
      kind: 'validation',
      code: 'invalid_params',
      message: `Invalid arguments: ${name}: must be a finite number of milliseconds greater than 0. No request was sent to TikTok.`,
    });
  }
  return value;
}

function attemptsFrom(retries: number | undefined, fallback: number): number {
  const raw = retries ?? fallback;
  if (!Number.isFinite(raw) || raw < 0) return 1 + fallback;
  return 1 + Math.trunc(raw);
}

/**
 * A data-endpoint call: egress-guarded, envelope-decoded (CC-B1/CC-B2/CC-B9),
 * retried per its class (CC-B7) and resolved with the envelope's `data` payload
 * (or the whole object when the endpoint answers without a `data` member).
 *
 * Defaults: `timeoutMs` 30_000 (`TT_TIMEOUT_MS`), `maxAttempts` 3 for the
 * `read` class and 1 for every other class, `budgetMs` `timeoutMs *
 * maxAttempts`, `clock` `systemClock`, `random` `Math.random`, `logger` silent.
 */
export async function ttRequest<T>(opts: TtRequestOptions): Promise<T> {
  const clock = opts.clock ?? systemClock;
  const logger = opts.logger ?? silentLogger;
  const random = opts.random ?? Math.random;
  const timeoutMs = positiveMs(opts.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs');
  const attempts =
    opts.retryClass === 'read'
      ? Math.max(1, Math.trunc(opts.maxAttempts ?? DEFAULT_READ_ATTEMPTS))
      : 1;
  const shownUrl = safeUrlText(opts.url);
  const fields = { method: opts.method, url: shownUrl, retry_class: opts.retryClass };

  if (opts.method === 'GET' && opts.body !== undefined) {
    throw new TikTokError({
      kind: 'validation',
      code: 'invalid_params',
      message:
        'Invalid arguments: body: a GET request cannot carry a body — put parameters in the query string. No request was sent to TikTok.',
    });
  }

  const egress = opts.egress ?? 'api';
  if (egress === 'oembed' && opts.bearer !== undefined) {
    throw new TikTokError({
      kind: 'validation',
      code: 'invalid_params',
      message:
        'Invalid arguments: bearer: the oEmbed endpoint is public — an access token is never sent to it. No request was sent to TikTok.',
    });
  }
  const target = guardUrl(opts.url, egress, logger, fields);
  // Defense in depth: the credential store registers tokens too, but an error
  // built here must never be able to quote one (SECURITY.md § Redaction).
  if (opts.bearer !== undefined) registerSecret(opts.bearer);

  const headers: Record<string, string> = { accept: 'application/json' };
  if (opts.bearer !== undefined) headers['authorization'] = `Bearer ${opts.bearer}`;
  const spec: RequestSpec = {
    method: opts.method,
    headers,
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  };
  if (opts.body !== undefined)
    headers['content-type'] = 'application/json; charset=UTF-8';

  const ctx: FailureContext & { signal?: AbortSignal; concurrency?: HostConcurrency } = {
    retryClass: opts.retryClass,
    oembed: egress === 'oembed',
    shownUrl,
    method: opts.method,
    clock,
    timeoutMs,
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
    ...(opts.concurrency === undefined ? {} : { concurrency: opts.concurrency }),
  };

  return withRetries<T>(
    {
      attempts,
      retryClass: opts.retryClass,
      clock,
      logger,
      random,
      budgetDeadlineMs:
        clock.now() + positiveMs(opts.budgetMs, timeoutMs * attempts, 'budgetMs'),
      fields,
      ...(opts.signal === undefined ? {} : { signal: opts.signal }),
    },
    async (attemptNo) => {
      logger.debug('tiktok request', {
        ...fields,
        attempt: attemptNo,
        timeout_ms: timeoutMs,
      });
      try {
        const pin = await preflightDns(target.hostname, opts.lookup, logger, fields);
        const raw = await performRequest(target, spec, ctx, pin);
        logger.debug('tiktok response', {
          ...fields,
          attempt: attemptNo,
          status: raw.status,
        });
        return decodeEnvelope<T>(raw, ctx);
      } catch (error) {
        return outcomeFromThrow<T>(error);
      }
    },
  );
}

// ---------------------------------------------------------------------------
// oauthRequest — the flat OAuth decoder (CC-A12)
// ---------------------------------------------------------------------------

function encodeFormBody(body: unknown): string {
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  const record = asRecord(body);
  if (record === undefined) {
    throw new TikTokError({
      kind: 'validation',
      code: 'invalid_params',
      message:
        'Invalid arguments: body: an OAuth request body must be a string, URLSearchParams, or a flat object of string values. No request was sent to TikTok.',
    });
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || value === null) continue;
    params.set(key, typeof value === 'string' ? value : JSON.stringify(value));
  }
  return params.toString();
}

/**
 * A token-endpoint call. Three differences from `ttRequest`, all load-bearing:
 *
 * - the **flat** OAuth shape (`error` / `error_description` / `log_id`) is
 *   decoded and the `{data,error}` envelope decoder is never applied (CC-A12) —
 *   the resolved value is the response object verbatim, `data` and all;
 * - the body is form-encoded (`application/x-www-form-urlencoded`), as the
 *   token endpoints require;
 * - it is **never retried** (ARCHITECTURE § 6) and never sends an
 *   `Authorization` header — the client credentials live in the form body, so a
 *   `bearer` passed in the options is deliberately ignored.
 */
export async function oauthRequest<T>(opts: OauthRequestOptions): Promise<T> {
  const clock = opts.clock ?? systemClock;
  const logger = opts.logger ?? silentLogger;
  const timeoutMs = positiveMs(opts.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs');
  const shownUrl = safeUrlText(opts.url);
  const fields = { method: opts.method, url: shownUrl, retry_class: 'init' };
  const target = guardOauthUrl(
    opts.url,
    opts.allowLoopbackOrigin ?? false,
    logger,
    fields,
  );

  const headers: Record<string, string> = { accept: 'application/json' };
  const spec: RequestSpec = {
    method: opts.method,
    headers,
    ...(opts.body === undefined ? {} : { body: encodeFormBody(opts.body) }),
  };
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
  }

  const ctx: FailureContext & { signal?: AbortSignal } = {
    // OAuth calls share the `init` failure semantics: they are never retried.
    retryClass: 'init',
    oauth: true,
    shownUrl,
    method: opts.method,
    clock,
    timeoutMs,
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
  };

  logger.debug('tiktok oauth request', { ...fields, timeout_ms: timeoutMs });
  const pin = await preflightDns(target.hostname, opts.lookup, logger, fields);
  const raw = await performRequest(target, spec, ctx, pin);
  logger.debug('tiktok oauth response', { ...fields, status: raw.status });

  const parsed = parseJsonBody(raw.bodyText);
  const record = parsed.ok ? asRecord(parsed.value) : undefined;
  if (record === undefined) {
    throw upstreamFailure({
      kind: 'api',
      message:
        `The TikTok token endpoint answered ${ctx.method} ${shownUrl} with HTTP ${raw.status} and ` +
        `a body that is not a JSON object: ${bodySnippet(raw.bodyText)}`,
      retryable: false,
      remediation:
        'Usually a gateway in front of TikTok. Try the login/refresh again later.',
    });
  }

  const flatError = asString(record['error']);
  const logId = asString(record['log_id']);
  if (flatError !== undefined && flatError !== '') {
    const description = asString(record['error_description']);
    throw upstreamFailure({
      kind: 'auth',
      message:
        `The TikTok token endpoint rejected the request: ${cap(flatError, UPSTREAM_TEXT_MAX)} ` +
        `(HTTP ${raw.status}, log_id ${upstreamText(logId) ?? 'absent'})` +
        (description === undefined ? '' : ` — ${cap(description, UPSTREAM_TEXT_MAX)}`),
      retryable: false,
      apiCode: flatError,
      ...(logId === undefined ? {} : { logId }),
    });
  }
  if (raw.status < 200 || raw.status >= 300) {
    throw upstreamFailure({
      kind: 'api',
      message:
        `The TikTok token endpoint answered HTTP ${raw.status} without an OAuth error field ` +
        `(log_id ${upstreamText(logId) ?? 'absent'}).`,
      retryable: false,
      ...(logId === undefined ? {} : { logId }),
    });
  }
  // `record` is `parsed.value` narrowed to an object — the guard above already
  // rejected everything else, so this is the same value, minus a re-narrowing.
  return record as T;
}

// ---------------------------------------------------------------------------
// putChunk — raw HTTP upload PUT (TIKTOK-API § 1.3, § 4.6–4.8)
// ---------------------------------------------------------------------------

/** `bytes 0-{UPLOADED_BYTES}/{TOTAL}` on the response — the 416 resync source. */
function parseUploadedBytes(headers: Headers, requestRange: string): number | undefined {
  const raw = headers.get('content-range');
  if (raw === null) return undefined;
  const match = /^bytes\s+0-(\d+)\/(\d+)$/i.exec(raw.trim());
  if (match === null) return undefined;
  const uploaded = Number(match[1]);
  const total = Number(match[2]);
  const expected = Number(/^bytes\s+\d+-\d+\/(\d+)$/i.exec(requestRange.trim())?.[1]);
  // A range for another file, a nonzero start or an impossible count
  // cannot establish either a resume offset or a completion receipt.
  if (!Number.isSafeInteger(total) || total < 1 || total !== expected) return undefined;
  return Number.isSafeInteger(uploaded) && uploaded <= total ? uploaded : undefined;
}

/**
 * One chunk of a FILE_UPLOAD transfer.
 *
 * Contract points that are not negotiable:
 *
 * - **No `Authorization` header, ever.** The `upload_token` inside the URL is
 *   the credential (TIKTOK-API § 4.7 rule 4), which also means a long upload
 *   survives access-token expiry (CC-A3).
 * - The token is registered with `core/redact` and the URL is never logged or
 *   quoted beyond `origin + pathname` — not in a log line, not in an error.
 * - `Content-Range` is byte-identical across retries: it is built once and the
 *   same headers object is reused, so a retry cannot drift (CC-D6).
 *
 * Resolution vs rejection: any HTTP status TikTok actually returned resolves as
 * `ChunkPutResult` — including the terminal 4xx ones (400 planner bug, 403
 * expired URL, 404 unknown task) and 416, whose `uploadedBytes` is the resync
 * source. Mapping those statuses to user-facing outcomes is the api layer's job
 * (§ 4.8); this function only decides what is *retried*: 5xx, timeout and
 * network failures, `1 + chunkRetries` times, 4xx never. A failure with no HTTP
 * response at all (network, timeout, exhausted retries) rejects with
 * `TikTokError`.
 *
 * A `ReadableStream` body cannot be replayed, so it is attempted once; the
 * caller re-reads the byte range and calls again (the range makes that safe).
 */
export async function putChunk(opts: PutChunkOptions): Promise<ChunkPutResult> {
  const clock = opts.clock ?? systemClock;
  const logger = opts.logger ?? silentLogger;
  const random = opts.random ?? Math.random;
  const timeoutMs = positiveMs(opts.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs');
  const shownUrl = safeUrlText(opts.uploadUrl);
  const fields = {
    method: 'PUT',
    upload_url: shownUrl,
    retry_class: 'chunk',
    content_range: opts.contentRange,
  };

  const target = guardUrl(opts.uploadUrl, 'upload', logger, fields);
  const uploadToken = target.searchParams.get('upload_token');
  // SECURITY.md § 2.5: the upload_token is a bearer-equivalent secret sink.
  if (uploadToken !== null) registerSecret(uploadToken);

  const replayable = opts.body instanceof Uint8Array;
  const attempts = replayable
    ? attemptsFrom(opts.chunkRetries, DEFAULT_CHUNK_RETRIES)
    : 1;
  if (!replayable) {
    logger.debug('chunk body is not replayable — in-call retries disabled', fields);
  }

  const headers: Record<string, string> = {
    'content-range': opts.contentRange,
    'content-type': opts.contentType,
  };
  const contentLength =
    opts.contentLength ??
    (opts.body instanceof Uint8Array ? opts.body.byteLength : undefined);
  if (contentLength !== undefined) headers['content-length'] = String(contentLength);

  const spec: RequestSpec = {
    method: 'PUT',
    headers,
    body: opts.body,
    ...(replayable ? {} : { duplex: 'half' as const }),
  };

  const ctx: FailureContext & { signal?: AbortSignal; concurrency?: HostConcurrency } = {
    retryClass: 'chunk',
    shownUrl,
    method: 'PUT',
    clock,
    timeoutMs,
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
    ...(opts.concurrency === undefined ? {} : { concurrency: opts.concurrency }),
  };

  return withRetries<ChunkPutResult>(
    {
      attempts,
      retryClass: 'chunk',
      clock,
      logger,
      random,
      budgetDeadlineMs:
        clock.now() + positiveMs(opts.budgetMs, timeoutMs * attempts, 'budgetMs'),
      fields,
      ...(opts.signal === undefined ? {} : { signal: opts.signal }),
    },
    async (attemptNo) => {
      logger.debug('chunk put', { ...fields, attempt: attemptNo, timeout_ms: timeoutMs });
      let raw: RawResponse;
      try {
        const pin = await preflightDns(target.hostname, opts.lookup, logger, fields);
        raw = await performRequest(target, spec, ctx, pin);
      } catch (error) {
        return outcomeFromThrow<ChunkPutResult>(error);
      }
      const uploadedBytes = parseUploadedBytes(raw.headers, opts.contentRange);
      logger.debug('chunk put response', {
        ...fields,
        attempt: attemptNo,
        status: raw.status,
        ...(uploadedBytes === undefined ? {} : { uploaded_bytes: uploadedBytes }),
      });

      // 5xx is officially retryable with an identical Content-Range (§ 4.8).
      if (raw.status >= 500 && raw.status <= 599) {
        return {
          ok: false,
          status: raw.status,
          retryAfterMs: parseRetryAfterMs(raw.headers.get('retry-after'), clock.now()),
          retryable: true,
          error: new TikTokError({
            kind: 'network',
            code: 'upstream_error',
            message:
              `TikTok answered chunk PUT ${shownUrl} (${opts.contentRange}) with HTTP ` +
              `${raw.status}: ${bodySnippet(raw.bodyText)}`,
            retryable: true,
            remediation:
              'The identical byte range may be re-sent; the upload URL stays valid for about an hour after init.',
          }),
        };
      }

      return {
        ok: true,
        value: {
          status: raw.status,
          ...(uploadedBytes === undefined ? {} : { uploadedBytes }),
        },
      };
    },
  );
}
