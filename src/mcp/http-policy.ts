import { createHash, timingSafeEqual } from 'node:crypto';
import { canonicalHostName } from '../core/settings.js';

/** The `http` scheme's default port: an authority without one means this. */
const DEFAULT_HTTP_PORT = '80';

// ---------------------------------------------------------------------------
// DNS-rebinding defense
// ---------------------------------------------------------------------------

/**
 * What the `Host`/`Origin` check compares against. `loopbackOnly` is true when
 * the bind itself stays on the machine, which is the only case where the
 * reachable name is knowable: past loopback the operator has TLS termination in
 * front (CC-G6) and the name in `Host` is the proxy's, not ours.
 */
export interface OriginPolicy {
  loopbackOnly: boolean;
  /** The port actually bound, not the configured one — a test may bind 0. */
  port: number;
  /**
   * `TT_HTTP_ALLOWED_HOSTS`: when present, `Host` — and a browser's `Origin` —
   * must name one of these. It is what closes DNS rebinding past loopback,
   * where the bind alone cannot say which names are ours.
   */
  allowedHosts?: ReadonlySet<string>;
}

/** Loopback covers only what stays on the machine. `0.0.0.0` does not. */
export function isLoopbackName(hostname: string): boolean {
  if (hostname === 'localhost') return true;
  if (hostname === '::1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

/** `[::1]` in a URL or a `Host` header is the same host as `::1`. */
export function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

interface Authority {
  hostname: string;
  /** Absent when the header carried no port, which means the scheme default. */
  port?: string;
}

/**
 * The hostname as `Origin` and the allowlist both carry it (see
 * `canonicalHostName`). A name the URL parser refuses is kept lowercased: it can
 * match no allowlist entry and no loopback name, so the checks refuse it anyway.
 */
function canonicalHost(hostname: string): string {
  return canonicalHostName(hostname) ?? hostname.toLowerCase();
}

/**
 * Split an authority into hostname and port. IPv6 literals are bracketed by the
 * HTTP grammar, which is what makes the last-colon split safe for everything
 * else.
 */
function parseAuthority(value: string): Authority | undefined {
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end < 0) return undefined;
    const hostname = canonicalHost(trimmed.slice(1, end));
    const rest = trimmed.slice(end + 1);
    if (rest === '') return { hostname };
    if (!rest.startsWith(':')) return undefined;
    return withPort(hostname, rest.slice(1));
  }
  const colon = trimmed.lastIndexOf(':');
  if (colon < 0) return { hostname: canonicalHost(trimmed) };
  return withPort(canonicalHost(trimmed.slice(0, colon)), trimmed.slice(colon + 1));
}

/**
 * Only a decimal port in 1-65535 is an authority. Anything else would pass the
 * hostname gate and then earn a bare, envelope-less 400 from the SDK adapter.
 */
function withPort(hostname: string, port: string): Authority | undefined {
  if (!/^\d{1,5}$/.test(port)) return undefined;
  const value = Number(port);
  // Re-spelled: `:080` is port 80, and the comparison against the bound port
  // is by string.
  return value >= 1 && value <= 65_535 ? { hostname, port: String(value) } : undefined;
}

/**
 * The `Host` a request is handed to the SDK with, once the gate has accepted
 * it: the authority re-spelled canonically. The SDK's request adapter checks
 * `Host` again with its own, narrower grammar and answers a bare 400 to a
 * spelling it cannot reconcile with the URL parser's — `127.1` with a port of
 * 60000 or more, which an ephemeral bind hands out routinely — so a host the
 * gate already accepted must reach it in the one form both agree on.
 *
 * A value that does not parse is returned as it came: the gate refuses it
 * before this runs, so there is nothing to re-spell. Exported for the same
 * reason as the gate: the no-port form arrives only on the default port or through a proxy.
 */
export function canonicalHostHeader(value: string | undefined): string | undefined {
  const host = value === undefined ? undefined : parseAuthority(value);
  if (host === undefined) return value;
  const name = host.hostname.includes(':') ? `[${host.hostname}]` : host.hostname;
  return host.port === undefined ? name : `${name}:${host.port}`;
}

/**
 * The DNS-rebinding gate (CC-G6, SECURITY.md § Transport): the name of the
 * offending header, or `undefined` when the request may proceed.
 *
 * Exported so the non-loopback branch stays testable without binding a socket
 * beyond loopback on whoever runs the suite.
 *
 * `Host` is mandatory — a request that names no authority cannot be checked
 * against one. On a loopback bind it must *be* loopback and carry the bound
 * port, which is exactly what a rebound name (`evil.example` resolving to
 * 127.0.0.1) fails. Past loopback the name belongs to the proxy in front, so
 * only its syntax can be checked here.
 *
 * `Origin` is optional because non-browser clients never send one and rejecting
 * its absence would reject every correct client. When it *is* present a browser
 * is speaking, and it must name this very server: a loopback bind pins the
 * whole authority, a proxied bind pins the hostname (the port a browser sees is
 * the proxy's, not the one bound here).
 */
export function dnsRebindingRejection(
  headers: { host?: string | undefined; origin?: string | undefined },
  policy: OriginPolicy,
): 'Host' | 'Origin' | undefined {
  const host = headers.host === undefined ? undefined : parseAuthority(headers.host);
  if (host === undefined) return 'Host';
  const { allowedHosts } = policy;
  if (allowedHosts !== undefined && !allowedHosts.has(host.hostname)) return 'Host';
  if (policy.loopbackOnly) {
    if (!isLoopbackName(host.hostname)) return 'Host';
    if ((host.port ?? DEFAULT_HTTP_PORT) !== String(policy.port)) return 'Host';
  }

  const origin = headers.origin;
  if (origin === undefined) return undefined;
  let url: URL;
  try {
    // `Origin: null` (an opaque origin — sandboxed frame, cross-origin
    // redirect) does not parse here, and failing to parse is a rejection.
    url = new URL(origin);
  } catch {
    return 'Origin';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'Origin';
  const originHost = stripBrackets(url.hostname).toLowerCase();
  if (allowedHosts !== undefined && !allowedHosts.has(originHost)) return 'Origin';
  if (!policy.loopbackOnly) {
    return originHost === host.hostname ? undefined : 'Origin';
  }
  if (!isLoopbackName(originHost)) return 'Origin';
  const originPort = url.port === '' ? DEFAULT_HTTP_PORT : url.port;
  return originPort === String(policy.port) ? undefined : 'Origin';
}

// ---------------------------------------------------------------------------
// bearer
// ---------------------------------------------------------------------------

export function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * The credential out of `Authorization`, or the empty string when the header is
 * absent or is not a bearer. Absence deliberately yields a *value* instead of a
 * short circuit, so the comparison below runs identically either way.
 */
function presentedCredential(header: string | undefined): string {
  if (header === undefined) return '';
  const trimmed = header.trim();
  const space = trimmed.indexOf(' ');
  if (space < 0) return '';
  if (trimmed.slice(0, space).toLowerCase() !== 'bearer') return '';
  return trimmed.slice(space + 1).trim();
}

/**
 * Constant-time bearer comparison (SECURITY.md § Transport). Both sides are
 * hashed first: the digests are always 32 bytes, so `timingSafeEqual` never
 * sees a length mismatch and the wire length of the presented token leaks
 * nothing.
 */
export function bearerAccepted(header: string | undefined, expected: Buffer): boolean {
  return timingSafeEqual(sha256(presentedCredential(header)), expected);
}
