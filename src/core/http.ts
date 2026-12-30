/**
 * Public entry point for the HTTP client. Only http/transport.ts sends requests.
 *
 * Spec: CONTRACTS.md § core/http.ts (frozen signatures), ARCHITECTURE.md § 6
 * (egress control + the three-class retry matrix), SECURITY.md § 2.5 (egress
 * allowlist) and § 2.6 (DNS/rebinding seam), TIKTOK-API.md § 1.1–1.3 (the error
 * trichotomy), § 4.7 (`upload_url` anatomy + host rule) and § 4.8 (chunk-PUT
 * response table), CORNER-CASES.md CC-A12, CC-B1…CC-B9, CC-H1, CC-H2.
 *
 * Four responsibilities, in dependency order:
 *
 * 1. **Egress allowlist** (`assertAllowedUrl`) — default-deny, WHATWG-parsed,
 *    exact host match or one anchored regex. A bare `endsWith` is banned by
 *    spec (`open.tiktokapis.com.attacker.tld` ends with nothing useful, and
 *    `eviltiktokapis.com` ends with `tiktokapis.com`). Widening the list is a
 *    spec edit, never a runtime relaxation.
 * 2. **Response decoding** — TikTok answers in three unrelated shapes and the
 *    decoder is selected by *endpoint class*, never by sniffing: the
 *    `{data,error}` envelope for data endpoints (`ttRequest`, CC-B1), the flat
 *    OAuth object for token endpoints (`oauthRequest`, CC-A12), and bare HTTP
 *    statuses for chunk PUTs (`putChunk`, § 1.3). A non-JSON body is a
 *    first-class outcome, never a `JSON.parse` crash (CC-B2).
 * 3. **Retry classes** (CC-B7) — `read` retries 429/5xx/network with backoff
 *    and `Retry-After`; `init` is **never** retried, not even on 429 (CC-B4,
 *    CC-B5, CC-B8); `chunk` retries 5xx/timeout in-call with an **identical**
 *    `Content-Range`.
 * 4. **Chunk PUT** (`putChunk`) — raw HTTP, no `Authorization` header ever: the
 *    `upload_token` in the URL *is* the credential, so it is registered as a
 *    redaction secret and no log line or error message ever carries more of an
 *    upload URL than `origin + pathname` (SECURITY.md § 2.5, TIKTOK-API § 4.7
 *    rule 4).
 *
 * Seams and house rules this module obeys:
 *
 * - **Time** flows through the injected `Clock` only. Every wait is a
 *   deadline re-derived from `clock.now()` on each wake, sliced into bounded
 *   `sleep`s, so a suspended laptop shortens the remaining wait instead of
 *   extending it (CC-H1). `setTimeout`, `Date.now` and `AbortSignal.timeout`
 *   are all banned here — the last one because it is a real timer the mock
 *   clock cannot drive.
 * - **`fetch`** is read off `globalThis` at call time, which is the seam the
 *   test harness swaps (`withFetch`).
 * - **Settings are never imported.** Every knob is an option with a documented
 *   default that mirrors CONFIGURATION.md; the composition root passes
 *   `settings.*` in explicitly. This file therefore has no hidden dependency
 *   on process state.
 * - **Logging** goes through an injected `Logger` (stderr-only, redacting) and
 *   defaults to a silent one, so importing this module never writes anywhere.
 *   Field names are restricted to `core/redact`'s allowlist.
 */

import type { HostConcurrency } from './runtime-state.js';
import type { Clock } from './clock.js';
import type { Logger } from './log.js';

// ---------------------------------------------------------------------------
// public types
// ---------------------------------------------------------------------------

/**
 * Retry class, chosen by the caller from the endpoint's semantics
 * (ARCHITECTURE § 6 keeps the path→class mapping; this module only enforces the
 * behavior of a class):
 *
 * - `read` — idempotent reads: retry 429/5xx/network with backoff and
 *   `Retry-After` (CC-B3).
 * - `init` — publish inits: **never** retried (CC-B4/CC-B5); an upstream 429 is
 *   terminal with a wait hint (CC-B8).
 * - `chunk` — upload PUTs: in-call `1 + chunkRetries` attempts with an
 *   identical `Content-Range` (CC-B7). Used by `putChunk`.
 */
export type RetryClass = 'read' | 'init' | 'chunk';

/**
 * Egress class a URL is checked against (SECURITY.md § Egress control):
 * `api` — the API host; `upload` — the API host plus the upload hosts;
 * `oembed` — exactly `https://www.tiktok.com/oembed`.
 */
export type EgressKind = 'api' | 'upload' | 'oembed';

/** Injectable DNS seam — shape-compatible with `node:dns`'s `lookup`. */
export type LookupFn = typeof import('node:dns').lookup;

export interface TtRequestOptions {
  method: 'GET' | 'POST';
  /** Must pass `assertAllowedUrl(url, egress)`; rejected before any fetch. */
  url: string;
  /** JSON request payload. `POST` only — a `GET` with a body is a caller bug. */
  body?: unknown;
  retryClass: RetryClass;
  /** Access token. Absent on OAuth calls and on every upload PUT. */
  bearer?: string;
  /** Per-attempt timeout; defaults to 30_000 ms (`TT_TIMEOUT_MS`). */
  timeoutMs?: number;
  signal?: AbortSignal;
  clock?: Clock;
  /**
   * DNS seam (SECURITY.md § DNS resolve-and-pin). When present, the hostname is
   * resolved through it, every answer is vetted, and the connection is pinned
   * to the vetted answers. Absent ⇒ `fetch` resolves on its own, unvetted.
   */
  lookup?: LookupFn;

  // ---- additive options (documented deviations from CONTRACTS.md) ----

  /**
   * Total attempts for the `read` class; defaults to 3 (ARCHITECTURE § 6). Any
   * other class is 1 attempt regardless. Values below 1 are clamped to 1.
   */
  maxAttempts?: number;
  /**
   * Overall wall-clock budget for the call including backoff waits; defaults to
   * `timeoutMs * maxAttempts`. This is the "remaining budget" `Retry-After` is
   * capped against (CC-B3).
   */
  budgetMs?: number;
  /** Sink for diagnostics; defaults to a silent logger. */
  logger?: Logger;
  /** Jitter source; defaults to `Math.random`. Tests inject a seeded stream. */
  random?: () => number;
  /**
   * Per-host cap on in-flight attempts (`TT_MAX_CONCURRENT`, ARCHITECTURE § 6
   * item 4). Absent ⇒ unbounded. See {@link acquireHostSlot}.
   */
  concurrency?: HostConcurrency;
  /**
   * Egress class `url` is checked against; defaults to `api`. `oembed` is the
   * public, unauthenticated oEmbed endpoint (A11): a `bearer` is refused there,
   * so an access token can never reach `www.tiktok.com`.
   */
  egress?: 'api' | 'oembed';
}

/** Options `oauthRequest` accepts: no retry class — OAuth is never retried. */
export type OauthRequestOptions = Omit<
  TtRequestOptions,
  'retryClass' | 'concurrency' | 'egress'
> & {
  /**
   * Accept a **loopback** origin instead of the pinned API host.
   *
   * Additive test-only seam, set by `core/oauth` and only when
   * `TT_OAUTH_BASE_URL` (CONFIGURATION.md § Internal / test-only) names a
   * loopback address. Cross-process tests fork the compiled build and cannot
   * inject a `fetch` stub into the child, so the token endpoint has to be
   * redirected through the environment (TESTING.md § multi-process).
   *
   * The relaxation is deliberately the narrowest one that makes that work: the
   * host must be loopback, so a mis-set override can leak a token to a listener
   * on this machine and nowhere else. Userinfo is still rejected, and every
   * non-loopback host still goes through `assertAllowedUrl` unchanged.
   */
  allowLoopbackOrigin?: boolean;
};

export interface ChunkPutResult {
  /** The HTTP status TikTok answered with (201/206/400/403/404/416/5xx). */
  status: number;
  /**
   * Bytes TikTok reports as accepted, parsed from the response's
   * `Content-Range: bytes 0-{UPLOADED_BYTES}/{TOTAL}` when present — chiefly on
   * 416, where it is the resync source (TIKTOK-API § 4.8, CC-D6). Reported
   * verbatim, in the same units as `status/fetch`'s `uploaded_bytes`; no ±1
   * arithmetic is applied here because the upstream unit is only pinned by
   * probe P-11.
   */
  uploadedBytes?: number;
}

export interface PutChunkOptions {
  /** Must pass `assertAllowedUrl(uploadUrl, "upload")`. Never logged whole. */
  uploadUrl: string;
  /** `bytes {first}-{last}/{total}` — byte-identical across retries (CC-D6). */
  contentRange: string;
  contentType: string;
  body: ReadableStream<Uint8Array> | Uint8Array;
  /** Per-attempt timeout. `TT_UPLOAD_TIMEOUT_MS` default (120_000) lives in settings. */
  timeoutMs: number;
  signal?: AbortSignal;

  // ---- additive options (documented deviations from CONTRACTS.md) ----

  clock?: Clock;
  lookup?: LookupFn;
  /** Retries after the first attempt; defaults to 3 (`TT_CHUNK_RETRIES`). */
  chunkRetries?: number;
  /** Overall budget for the chunk including backoff; defaults to `timeoutMs * attempts`. */
  budgetMs?: number;
  logger?: Logger;
  random?: () => number;
  /**
   * `Content-Length` for a streamed body. TikTok requires the header on every
   * chunk PUT (TIKTOK-API § 4.6); for a `Uint8Array` body it is derived, for a
   * `ReadableStream` the caller must supply it or the request goes out chunked.
   */
  contentLength?: number;
  /** Per-host cap on in-flight attempts, as on {@link TtRequestOptions}. */
  concurrency?: HostConcurrency;
}

export { assertAllowedUrl } from './http/egress.js';
export { pinnedAgent, pinnedLookup, outboundLookup } from './http/dns.js';
export { hostSlotsInUse, OEMBED_MAX_BYTES } from './http/transport.js';
export { ttRequest, oauthRequest, putChunk } from './http/index.js';
export { chunkRetryWait, sleepUntil } from './http/retry.js';
