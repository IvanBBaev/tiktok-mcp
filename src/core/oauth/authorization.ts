import { createHash, randomBytes as cryptoRandomBytes } from 'node:crypto';

import { systemClock, type Clock } from '../clock.js';
import { TikTokError } from '../errors.js';
import { oauthRequest, type LookupFn } from '../http.js';
import type { Logger } from '../log.js';
import { registerSecret } from '../redact.js';
import type { Settings } from '../settings.js';

// ---------------------------------------------------------------------------
// endpoints
// ---------------------------------------------------------------------------

/** The API origin every token/revoke call is pinned to (SECURITY.md § 2.5). */
export const API_ORIGIN = 'https://open.tiktokapis.com';

/**
 * The consent screen. A **different host** from the API origin, and one this
 * process never fetches — the URL is handed to a browser, so it is outside the
 * egress allowlist by construction.
 */
const AUTHORIZE_ORIGIN = 'https://www.tiktok.com';

const AUTHORIZE_PATH = '/v2/auth/authorize/';
export const TOKEN_PATH = '/v2/oauth/token/';

/** TikTok's label for its hex variant of PKCE (AUTH.md § 2). */
const CHALLENGE_METHOD = 'S256';

/** Bytes drawn for the PKCE verifier and for `state`; 32 → 43 base64url chars. */
const ENTROPY_BYTES = 32;

/** RFC 7636 § 4.1 — the verifier alphabet and length window. */
const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

/**
 * A loopback origin the test-only `TT_OAUTH_BASE_URL` override may name.
 * Anything else is **ignored** rather than rejected, exactly as
 * CONFIGURATION.md § Internal / test-only says: the variable is unsupported,
 * and a stray value in a real environment must not be able to redirect a token
 * exchange or to break one.
 */
const LOOPBACK_HOST_RE = /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])$/;

// ---------------------------------------------------------------------------
// types
// ---------------------------------------------------------------------------

export interface TokenSet {
  accessToken: string;
  /** ISO-8601 UTC, computed as `received_at + expires_in` (CC-A4/CC-H2). */
  accessExpiresAt: string;
  refreshToken: string;
  /** ISO-8601 UTC, computed as `received_at + refresh_expires_in`. */
  refreshExpiresAt: string;
  openId: string;
  /** Scopes TikTok actually **granted** — a partial grant is normal (CC-A7). */
  scopes: string[];
}

/** Seams every network-facing entry point shares. Additive to CONTRACTS.md. */
export interface CallSeams {
  clock?: Clock;
  logger?: Logger;
  signal?: AbortSignal;
  /** Per-attempt timeout; `core/http`'s 30 s default when absent. */
  timeoutMs?: number;
  lookup?: LookupFn;
  /** Resolved settings; `loadSettings()` when absent. */
  settings?: Settings;
}

export interface BuildAuthUrlOptions {
  clientKey: string;
  scopes: string[];
  redirectUri: string;

  // ---- additive options (documented deviations from CONTRACTS.md) ----

  /** Entropy seam: a seeded generator makes the URL reproducible in tests. */
  randomBytes?: (size: number) => Uint8Array;
  settings?: Settings;
}

export interface ExchangeCodeOptions extends CallSeams {
  clientKey: string;
  clientSecret: string;
  /** URL-decoded **exactly once** by the caller (AUTH.md § 1.1). */
  code: string;
  verifier: string;
  /** Byte-identical to the `redirect_uri` sent in the authorize URL. */
  redirectUri: string;
}

// ---------------------------------------------------------------------------
// PKCE (CC-A13)
// ---------------------------------------------------------------------------

/**
 * The PKCE challenge for `verifier`: **lowercase hex** SHA-256, 64 characters.
 *
 * This is TikTok's documented deviation from RFC 7636 ("Create the code
 * challenge by hashing the code verifier using hex encoding of SHA256"), and
 * it is the only place in the codebase where the encoding is chosen. The
 * base64url form the RFC mandates — and every PKCE library produces by
 * default — is rejected by TikTok's token endpoint with `invalid_request`.
 *
 * @throws TikTokError `kind: "validation"` when the verifier is outside RFC
 *   7636's alphabet or length window. TikTok would answer such a verifier with
 *   an opaque `invalid_request` after a round trip; failing locally names the
 *   real problem.
 */
export function pkceChallenge(verifier: string): string {
  if (!VERIFIER_RE.test(verifier)) {
    throw new TikTokError({
      kind: 'validation',
      code: 'invalid_pkce_verifier',
      message:
        'The PKCE code verifier must be 43–128 characters from the RFC 7636 ' +
        'unreserved set (A-Z a-z 0-9 - . _ ~). No request was sent to TikTok.',
    });
  }
  return createHash('sha256').update(verifier, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// authorize URL
// ---------------------------------------------------------------------------

/** base64url without padding — RFC 7636's recommended verifier construction. */
function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

/**
 * Where the OAuth endpoints live. `TT_OAUTH_BASE_URL` (internal, unsupported)
 * redirects them to a local stub for the cross-process tests; a value that is
 * not a loopback origin is ignored, so the variable can never point a real
 * token exchange at someone else's host.
 */
export function originFor(settings: Settings | undefined, fallback: string): string {
  const override = settings?.oauthBaseUrl;
  if (override === undefined || override === '') return fallback;
  let parsed: URL;
  try {
    parsed = new URL(override);
  } catch {
    return fallback;
  }
  return LOOPBACK_HOST_RE.test(parsed.hostname) ? parsed.origin : fallback;
}

/**
 * The consent URL plus the two secrets the caller must keep until the
 * exchange: the PKCE `verifier` and the CSRF `state`.
 *
 * `redirect_uri` is passed through byte-for-byte — it must match the token
 * exchange exactly, trailing slash included (AUTH.md § 1.1), so this function
 * deliberately does not normalize it.
 *
 * @throws TikTokError `kind: "validation"` for an empty scope list, or a
 *   `redirect_uri` that is not an absolute URL. Both would otherwise surface
 *   as an opaque consent-screen error after a browser round trip.
 */
export function buildAuthUrl(opts: BuildAuthUrlOptions): {
  url: string;
  state: string;
  verifier: string;
} {
  if (opts.clientKey.trim() === '') {
    throw new TikTokError({
      kind: 'validation',
      code: 'missing_client_key',
      message: 'TT_CLIENT_KEY is empty, so no authorization URL can be built.',
      remediation:
        'Set TT_CLIENT_KEY to the client key of your app at developers.tiktok.com.',
    });
  }
  if (opts.scopes.length === 0) {
    throw new TikTokError({
      kind: 'validation',
      code: 'invalid_params',
      message:
        'Invalid arguments: scopes: at least one scope must be requested. ' +
        'No request was sent to TikTok.',
    });
  }
  let redirect: URL | undefined;
  try {
    redirect = new URL(opts.redirectUri);
  } catch {
    redirect = undefined;
  }
  if (
    redirect === undefined ||
    (redirect.protocol !== 'http:' && redirect.protocol !== 'https:')
  ) {
    throw new TikTokError({
      kind: 'validation',
      code: 'invalid_params',
      message:
        'Invalid arguments: redirect_uri: expected an absolute http(s) URL such as ' +
        'http://127.0.0.1:8000/callback/. No request was sent to TikTok.',
    });
  }

  const random = opts.randomBytes ?? cryptoRandomBytes;
  const verifier = base64url(random(ENTROPY_BYTES));
  const state = base64url(random(ENTROPY_BYTES));

  const url = new URL(AUTHORIZE_PATH, originFor(opts.settings, AUTHORIZE_ORIGIN));
  url.searchParams.set('client_key', opts.clientKey);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', opts.scopes.join(','));
  url.searchParams.set('redirect_uri', opts.redirectUri);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', pkceChallenge(verifier));
  url.searchParams.set('code_challenge_method', CHALLENGE_METHOD);

  // The verifier is a credential until the exchange completes: it is what a
  // stolen authorization code would still need.
  registerSecret(verifier);
  return { url: url.toString(), state, verifier };
}

// ---------------------------------------------------------------------------
// token responses
// ---------------------------------------------------------------------------

/** The flat token-endpoint payload, before validation (TIKTOK-API § 1.2). */
export interface RawTokenResponse {
  access_token?: unknown;
  expires_in?: unknown;
  open_id?: unknown;
  refresh_expires_in?: unknown;
  refresh_token?: unknown;
  scope?: unknown;
  token_type?: unknown;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Accept whole seconds, including decimal strings, only if the resulting UTC date exists. */
function expiryAt(nowMs: number, value: unknown): string | undefined {
  const seconds =
    typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 1) {
    return undefined;
  }
  const expiry = new Date(nowMs + seconds * 1_000);
  return Number.isFinite(expiry.getTime()) ? expiry.toISOString() : undefined;
}

/**
 * Validate a token response and turn it into a `TokenSet`.
 *
 * A missing or malformed field must fail before persistence. Half a
 * token set persisted over a working one is how a profile gets bricked. The
 * error names the fields, never the values.
 */
export function toTokenSet(raw: RawTokenResponse, nowMs: number): TokenSet {
  const accessToken = asString(raw.access_token);
  const refreshToken = asString(raw.refresh_token);
  const openId = asString(raw.open_id);
  const accessExpiresAt = expiryAt(nowMs, raw.expires_in);
  const refreshExpiresAt = expiryAt(nowMs, raw.refresh_expires_in);

  const invalid: string[] = [];
  if (accessToken === undefined) invalid.push('access_token');
  if (refreshToken === undefined) invalid.push('refresh_token');
  if (openId === undefined) invalid.push('open_id');
  if (accessExpiresAt === undefined) invalid.push('expires_in');
  if (refreshExpiresAt === undefined) invalid.push('refresh_expires_in');
  if (
    accessToken === undefined ||
    refreshToken === undefined ||
    openId === undefined ||
    accessExpiresAt === undefined ||
    refreshExpiresAt === undefined
  ) {
    throw new TikTokError({
      kind: 'auth',
      code: 'oauth_error',
      message:
        `Missing or invalid fields in the TikTok token response: ${invalid.join(', ')}. ` +
        'Nothing was stored.',
      retryable: false,
      remediation:
        'Try the login again; if it repeats, TikTok changed the response shape.',
    });
  }

  // Registered before anything can throw with them in scope (SECURITY.md § 2.5).
  registerSecret(accessToken);
  registerSecret(refreshToken);

  const scope = asString(raw.scope) ?? '';
  return {
    accessToken,
    accessExpiresAt,
    refreshToken,
    refreshExpiresAt,
    openId,
    scopes: scope
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== ''),
  };
}

/** Options every token-endpoint POST shares, resolved from the seams. */
export function requestOptions(
  seams: CallSeams,
  origin: string,
  path: string,
  body: Record<string, string>,
): Parameters<typeof oauthRequest>[0] {
  // `originFor` is the only producer of `origin`, so it is always parseable —
  // one of the two pinned constants, or the `origin` of a URL it parsed itself.
  // The loopback question is therefore answered from the request URL that has to
  // be built anyway, rather than from a second, separately guarded parse of the
  // same string.
  const url = new URL(path, origin);
  const allowLoopbackOrigin = LOOPBACK_HOST_RE.test(url.hostname);
  return {
    method: 'POST',
    url: url.toString(),
    body,
    ...(allowLoopbackOrigin ? { allowLoopbackOrigin } : {}),
    ...(seams.clock === undefined ? {} : { clock: seams.clock }),
    ...(seams.logger === undefined ? {} : { logger: seams.logger }),
    ...(seams.signal === undefined ? {} : { signal: seams.signal }),
    ...(seams.timeoutMs === undefined ? {} : { timeoutMs: seams.timeoutMs }),
    ...(seams.lookup === undefined ? {} : { lookup: seams.lookup }),
  };
}

// ---------------------------------------------------------------------------
// code exchange
// ---------------------------------------------------------------------------

/**
 * Trade an authorization code for a token set (AUTH.md § 1.2 step 3).
 *
 * Persisting is the caller's job — `cli/login` owns the "which profile, and is
 * it safe to overwrite" decision (CC-A11).
 *
 * @throws TikTokError `oauth_error` when TikTok rejects the exchange (the flat
 *   OAuth shape, decoded by `oauthRequest`, CC-A12), or when the response is
 *   missing a field the token set needs.
 */
export async function exchangeCode(opts: ExchangeCodeOptions): Promise<TokenSet> {
  // The authorization code shares its field name with the error-catalog `code`,
  // which is on the log allowlist — so the value is registered explicitly.
  registerSecret(opts.code);
  registerSecret(opts.clientSecret);
  const clock = opts.clock ?? systemClock;
  const origin = originFor(opts.settings, API_ORIGIN);

  const raw = await oauthRequest<RawTokenResponse>(
    requestOptions(opts, origin, TOKEN_PATH, {
      client_key: opts.clientKey,
      client_secret: opts.clientSecret,
      code: opts.code,
      grant_type: 'authorization_code',
      redirect_uri: opts.redirectUri,
      code_verifier: opts.verifier,
    }),
  );
  return toTokenSet(raw, clock.now());
}
