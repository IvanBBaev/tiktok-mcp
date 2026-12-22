import type { EgressKind } from '../http.js';
import { TikTokError, isTikTokError } from '../errors.js';
import { egressBlocked } from './errors.js';
import { safeUrlText } from './helpers.js';
import type { Logger } from '../log.js';

// ---------------------------------------------------------------------------
// egress allowlist (SECURITY.md § 2.5, TIKTOK-API.md § 4.7)
// ---------------------------------------------------------------------------

/** The one API host. Also a legal `upload_url` host per TIKTOK-API § 4.7. */
const API_HOST = 'open.tiktokapis.com';

/** The non-regional upload host TikTok's own examples show. */
const UPLOAD_HOST = 'open-upload.tiktokapis.com';

/**
 * Regional upload hosts (`upload.us.tiktokapis.com`, …). Anchored at both ends
 * and dot-delimited on purpose: the label may not contain a dot, so
 * `upload.a.evil.tiktokapis.com` and `upload.us.tiktokapis.com.evil.tld` are
 * both rejected. New observed shapes widen this pattern in the spec first.
 */
const REGIONAL_UPLOAD_HOST_RE = /^upload\.[a-z0-9-]{1,16}\.tiktokapis\.com$/;

/**
 * TikTok's public oEmbed endpoint (TOOLS.md § 3.17). The `oembed` egress class
 * admits exactly this host **and** exactly this path — nothing else on
 * `www.tiktok.com` is reachable, and no other class reaches this host.
 */
const OEMBED_HOST = 'www.tiktok.com';
const OEMBED_PATH = '/oembed';

// ---------------------------------------------------------------------------
// allowlist
// ---------------------------------------------------------------------------

function hostAllowed(hostname: string, kind: EgressKind): boolean {
  // Exact matches only — `endsWith` would accept `eviltiktokapis.com`, and a
  // non-anchored regex would accept `open.tiktokapis.com.attacker.tld`.
  if (kind === 'oembed') return hostname === OEMBED_HOST;
  if (hostname === API_HOST) return true;
  if (kind === 'api') return false;
  return hostname === UPLOAD_HOST || REGIONAL_UPLOAD_HOST_RE.test(hostname);
}

/**
 * The default-deny egress rule as a pure function: the parsed `URL` when the
 * input is accepted, otherwise the `TikTokError` (`kind: "validation"`,
 * `code: "egress_blocked"`) naming the first rule it broke. Nothing is thrown
 * here — `assertAllowedUrl` raises the verdict, and `guardUrl` reads the reason
 * off it for the log line first — so no caller narrows a `catch` binding.
 *
 * Accepted iff **all** of:
 * - the WHATWG parser accepts it as an absolute URL;
 * - scheme is exactly `https:` (an `http:` URL is rejected, never upgraded);
 * - the URL has no userinfo, including embedded credentials;
 * - the port is 443 — either implicit or the explicit `:443` the WHATWG parser
 *   normalizes away; any other authority port is rejected;
 * - `kind: "api"` ⇒ host is exactly `open.tiktokapis.com`;
 *   `kind: "upload"` ⇒ host is exactly `open.tiktokapis.com`, exactly
 *   `open-upload.tiktokapis.com`, or matches
 *   `^upload\.[a-z0-9-]{1,16}\.tiktokapis\.com$` (TIKTOK-API § 4.7 rule 2);
 *   `kind: "oembed"` ⇒ host is exactly `www.tiktok.com` and the path is
 *   exactly `/oembed` (the query string carries the video URL).
 *
 * Host comparison uses `URL.hostname`, i.e. the parser's IDNA/percent-decoded,
 * lower-cased form: `HTTPS://OPEN.TIKTOKAPIS.COM` is the allowlisted host,
 * while a homograph such as `оpen.tiktokapis.com` becomes `xn--pen-6kc…` and is
 * rejected. A trailing-dot host (`open.tiktokapis.com.`) is a different name
 * and is rejected too.
 */
function checkAllowedUrl(url: string, kind: EgressKind): URL | TikTokError {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return egressBlocked('not a parsable absolute URL', '<unparsable url>');
  }
  const shown = safeUrlText(url);
  if (parsed.protocol !== 'https:') {
    return egressBlocked(`scheme "${parsed.protocol}" is not https:`, shown);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return egressBlocked('the URL carries userinfo credentials', shown);
  }
  if (parsed.port !== '') {
    return egressBlocked(`port ${parsed.port} is not 443`, shown);
  }
  if (!hostAllowed(parsed.hostname, kind)) {
    return egressBlocked(`host is not allowlisted for ${kind} calls`, shown);
  }
  if (kind === 'oembed' && parsed.pathname !== OEMBED_PATH) {
    return egressBlocked(`path is not the oEmbed endpoint ${OEMBED_PATH}`, shown);
  }
  return parsed;
}

/**
 * Default-deny egress guard. Throws `TikTokError` (`kind: "validation"`,
 * `code: "egress_blocked"`) before any socket is opened; returns the parsed
 * `URL` so callers reuse the normalized form instead of re-parsing. The rules
 * are `checkAllowedUrl`'s, above.
 */
export function assertAllowedUrl(url: string, kind: EgressKind): URL {
  const verdict = checkAllowedUrl(url, kind);
  if (isTikTokError(verdict)) throw verdict;
  return verdict;
}

/**
 * Loopback literals a test-only OAuth origin override may name. `localhost` is
 * excluded on purpose: it is a *name*, and what it resolves to is not this
 * module's to decide. `URL.hostname` keeps IPv6 in its bracketed form.
 */
const LOOPBACK_HOST_RE = /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])$/;

/**
 * The OAuth variant of `guardUrl`: a loopback origin is accepted when the
 * caller opted in (`allowLoopbackOrigin`, see `OauthRequestOptions`); anything
 * else falls through to the unchanged default-deny allowlist.
 */
export function guardOauthUrl(
  raw: string,
  allowLoopbackOrigin: boolean,
  logger: Logger,
  fields: Record<string, unknown>,
): URL {
  if (allowLoopbackOrigin) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(raw);
    } catch {
      parsed = undefined;
    }
    if (
      parsed !== undefined &&
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.username === '' &&
      parsed.password === '' &&
      LOOPBACK_HOST_RE.test(parsed.hostname)
    ) {
      return parsed;
    }
  }
  return guardUrl(raw, 'api', logger, fields);
}

/** Guard + a log line that carries origin and path only (never the query). */
export function guardUrl(
  raw: string,
  kind: EgressKind,
  logger: Logger,
  fields: Record<string, unknown>,
): URL {
  const verdict = checkAllowedUrl(raw, kind);
  if (!isTikTokError(verdict)) return verdict;
  logger.warn('egress blocked', {
    ...fields,
    url: safeUrlText(raw),
    reason: verdict.message,
  });
  throw verdict;
}
