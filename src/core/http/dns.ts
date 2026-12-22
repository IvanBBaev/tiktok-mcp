import { isIPv4, isIPv6, type LookupFunction } from 'node:net';
import type { LookupFn } from '../http.js';
import type { Logger } from '../log.js';
import type { LookupAddress } from 'node:dns';
import { TikTokError } from '../errors.js';
import { cap } from './helpers.js';
import { egressBlocked } from './errors.js';
import { Agent } from 'undici';

// ---------------------------------------------------------------------------
// DNS seam (SECURITY.md § 2.6)
// ---------------------------------------------------------------------------

/**
 * Private, loopback, link-local and otherwise non-routable literals. Used to
 * refuse a DNS answer that points an allowlisted name at an internal address
 * (the DNS-rebinding shape of SSRF). Anything that does not parse as an IP
 * address is refused too — a resolver answer is always a literal, so a string
 * that is not one is not something to connect to.
 */
function isPrivateAddress(address: string): boolean {
  const value = address.trim().toLowerCase();
  if (isIPv4(value)) return isPrivateV4(value.split('.').map(Number));
  // Brackets a URL host carries and a zone id (`fe80::1%en0`) are not part of
  // the address itself.
  const v6 = value.replace(/^\[/, '').replace(/\]$/, '').replace(/%.*$/, '');
  if (!isIPv6(v6)) return true;
  return isPrivateV6(ipv6Hextets(v6));
}

/** `octets` are four integers in 0–255 (`isIPv4` or two hextets guarantee it). */
function isPrivateV4(octets: readonly number[]): boolean {
  const [a = 0, b = 0, c = 0] = octets;
  if (a === 0 || a === 10 || a === 127) return true; // this-network, private, loopback
  if (a === 169 && b === 254) return true; // link-local (169.254/16, incl. IMDS)
  if (a === 172 && b >= 16 && b <= 31) return true; // private 172.16/12
  if (a === 192 && b === 168) return true; // private 192.168/16
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF 192.0.0/24, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay anycast (deprecated)
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18/15
  return a >= 224; // multicast + reserved + broadcast
}

/**
 * The eight 16-bit groups of a valid IPv6 literal. The WHATWG URL serializer
 * does the normalization — it compresses, lowercases and rewrites an embedded
 * dotted IPv4 tail as two hex groups — so only the `::` gap is left to expand.
 * Classifying the groups rather than the text is what closes the spellings a
 * textual match misses: `0:0:0:0:0:0:0:0`, `::ffff:7f00:1`, `0::1`.
 */
function ipv6Hextets(v6: string): number[] {
  const host = new URL(`http://[${v6}]/`).hostname.slice(1, -1);
  const [head = '', tail] = host.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const gap = new Array<string>(8 - left.length - right.length).fill('0');
  return [...left, ...gap, ...right].map((group) => parseInt(group, 16));
}

/** The IPv4 address carried in two hextets. */
function embeddedV4(high: number, low: number): number[] {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff];
}

function isPrivateV6(h: readonly number[]): boolean {
  const [h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0, h6 = 0, h7 = 0] = h;
  const zeroTo4 = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0;
  // `::/96` (unspecified, loopback, the deprecated IPv4-compatible form) and
  // `::ffff:0:0/96` (IPv4-mapped): classified by the IPv4 they carry, which
  // makes `::` 0.0.0.0 and `::1` 0.0.0.1 — both "this network", both refused.
  if (zeroTo4 && (h5 === 0 || h5 === 0xffff)) return isPrivateV4(embeddedV4(h6, h7));
  // `::ffff:0:0:0/96` (SIIT, IPv4-translated): the same rule, one group over.
  const zeroTo3 = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0;
  if (zeroTo3 && h4 === 0xffff && h5 === 0) return isPrivateV4(embeddedV4(h6, h7));
  if (h0 === 0x64 && h1 === 0xff9b) {
    // NAT64: the well-known /96 translates the IPv4 it carries; the local-use
    // 64:ff9b:1::/48 is private by definition.
    if (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0)
      return isPrivateV4(embeddedV4(h6, h7));
    return h2 === 1;
  }
  // Only global unicast `2000::/3` is ever a public destination. Everything
  // outside it — the rest of `0000::/8`, discard `100::/64` and the dummy
  // prefix, SRv6 SIDs `5f00::/16`, unique-local `fc00::/7`, link- and
  // site-local `fe80::/9`, multicast `ff00::/8`, and the IETF-reserved space in
  // between — is refused by this one rule rather than an enumeration.
  if ((h0 & 0xe000) !== 0x2000) return true;
  if (h0 === 0x2002) return isPrivateV4(embeddedV4(h1, h2)); // 6to4 2002::/16
  // IETF protocol assignments 2001::/23 (Teredo, ORCHID, benchmarking, ...)
  // and documentation 2001:db8::/32 and 3fff::/20.
  if (h0 === 0x2001 && (h1 < 0x200 || h1 === 0xdb8)) return true;
  return h0 === 0x3fff && h1 < 0x1000;
}

/**
 * Resolve-and-pin, step one: honors the injectable `lookup` seam.
 *
 * When a `lookup` is injected, the allowlisted hostname is resolved through it
 * and the request is refused if *any* answer is a loopback/private/link-local/
 * multicast address. The vetted answers are returned so the attempt can pin
 * its connection to them ({@link pinnedAgent}) — `fetch` then never resolves
 * the name a second time, which closes the rebinding gap between this check and
 * the connect (probe P-15).
 *
 * With no `lookup` injected nothing extra happens, no resolution is spent and
 * `undefined` comes back: `fetch` resolves on its own.
 */
export async function preflightDns(
  hostname: string,
  lookup: LookupFn | undefined,
  logger: Logger,
  fields: Record<string, unknown>,
): Promise<readonly LookupAddress[] | undefined> {
  if (lookup === undefined) return undefined;
  const addresses = await new Promise<readonly LookupAddress[]>((resolve, reject) => {
    lookup(hostname, { all: true }, (error, result) => {
      if (error !== null) {
        reject(
          new TikTokError({
            kind: 'network',
            code: 'network_error',
            message: `Could not resolve ${hostname}: ${cap(error.message, 120)}`,
            retryable: true,
            remediation: 'Check DNS/network connectivity and call again.',
            cause: error,
          }),
        );
        return;
      }
      resolve(result);
    });
  });
  for (const entry of addresses) {
    if (isPrivateAddress(entry.address)) {
      logger.warn('egress blocked', { ...fields, hostname, reason: 'private_address' });
      throw egressBlocked(
        `DNS resolved ${hostname} to the non-routable address ${entry.address}`,
        `https://${hostname}`,
      );
    }
  }
  return addresses;
}

/**
 * Resolve-and-pin, step two: an undici dispatcher whose connect-time `lookup`
 * answers with `addresses` — the answers {@link preflightDns} already vetted —
 * and never consults a resolver. TLS is untouched: the certificate is still
 * validated against the URL's hostname, so a pin cannot launder a wrong host
 * (P-15 § 4). One agent per attempt, destroyed when the attempt settles.
 *
 * Exported for the loopback test that proves `fetch` honors the pin.
 */
export function pinnedAgent(addresses: readonly LookupAddress[]): Agent {
  return new Agent({ connect: { lookup: pinnedLookup(addresses) } });
}

/**
 * A `net` lookup that never resolves: it answers every query with the vetted
 * `addresses`, in the `all` shape when asked for it (`autoSelectFamily`) and as
 * the first address otherwise.
 */
export function pinnedLookup(addresses: readonly LookupAddress[]): LookupFunction {
  const [first] = addresses;
  return (_hostname, options, callback) => {
    // An empty answer never gets here: the resolver reports it as an error.
    if (options.all === true) callback(null, [...addresses]);
    else callback(null, first?.address ?? '', first?.family ?? 4);
  };
}

/**
 * The DNS seam the composition root hands to `core/http`: `node:dns`'s
 * `lookup` when resolve-and-pin is on, `undefined` when it is off.
 *
 * It is also off under Node's built-in environment proxy
 * (`NODE_USE_ENV_PROXY` plus a `*_PROXY` variable). There the proxy resolves
 * the name, a pin would route around the proxy, and the local resolver may not
 * even know the name — so the request goes through the proxy unpinned, exactly
 * as it did before resolve-and-pin existed.
 */
export function outboundLookup(
  enabled: boolean,
  env: NodeJS.ProcessEnv,
  lookup: LookupFn,
): LookupFn | undefined {
  if (!enabled) return undefined;
  const useEnvProxy = env['NODE_USE_ENV_PROXY'];
  const proxied =
    useEnvProxy !== undefined &&
    useEnvProxy !== '' &&
    useEnvProxy !== '0' &&
    ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'].some(
      (key) => (env[key] ?? '') !== '',
    );
  return proxied ? undefined : lookup;
}
