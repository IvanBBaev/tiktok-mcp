import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { boundPortOf } from '../core/net.js';
import { registerSecret } from '../core/redact.js';
import type { Settings } from '../core/settings.js';
import {
  CLI_NAME,
  type CallbackHandler,
  type CallbackReply,
  type CallbackRequest,
  type CliDeps,
  type CliIo,
  type ListenFn,
  type LoopbackServer,
} from './index.js';

/** The only host a redirect may be served on (CC-A8). */
export const LOOPBACK_HOST = '127.0.0.1';

/** The registered redirect path. The trailing slash is part of the contract. */
export const CALLBACK_PATH = '/callback/';

// ---------------------------------------------------------------------------
// callback plumbing (CC-A8 / CC-A9)
// ---------------------------------------------------------------------------

type CallbackResult =
  | { readonly ok: true; readonly code: string }
  | { readonly ok: false; readonly message: string };

function page(status: number, title: string, text: string): CallbackReply {
  return {
    status,
    body:
      '<!doctype html><meta charset="utf-8">' +
      `<title>${title}</title>` +
      '<body style="font:16px system-ui;margin:3rem">' +
      `<p>${text}</p></body>`,
  };
}

/**
 * The callback server only serves static pages: an
 * upstream `error` or a mismatched `state` is *described in the terminal*, never
 * echoed into a page, so nothing under TikTok's (or an attacker's) control is
 * ever reflected into the browser.
 */
const PAGE_OK = page(
  200,
  'Authorized',
  'Authorization complete — you can close this tab.',
);
const PAGE_ALREADY = page(
  200,
  'Already handled',
  'This authorization was already handled. Return to the terminal.',
);
const PAGE_FAILED = page(
  400,
  'Authorization failed',
  'Authorization failed. Return to the terminal for the reason.',
);
const PAGE_NOT_FOUND = page(404, 'Not found', 'Nothing is served here.');
const PAGE_FORBIDDEN = page(403, 'Forbidden', 'This request cannot complete login.');
const PAGE_BAD_METHOD = page(405, 'Method not allowed', 'Use a GET request.');

/** Constant-time, length-safe comparison of two UTF-8 strings. */
export function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  // timingSafeEqual throws on a length mismatch, so the lengths are compared
  // first — that leaks only the length, which the URL already reveals.
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** Sanitize an upstream OAuth error code before it reaches a human sentence. */
function safeErrorCode(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40);
  return cleaned === '' ? 'unspecified' : cleaned;
}

/**
 * Turn the query of a redirect into either the authorization code or the reason
 * it is unusable.
 *
 * `requireState` is the difference between the two entry paths: a callback the
 * loopback server received *must* carry a matching `state`, while a URL the user
 * pasted by hand is validated only when it carries one (CC-A10) — the user
 * vouching for a copy-pasted URL is the trust anchor there.
 */
export function parseCallbackQuery(
  params: URLSearchParams,
  expectedState: string,
  requireState: boolean,
): CallbackResult {
  const upstreamError = params.get('error');
  if (upstreamError !== null) {
    return {
      ok: false,
      message:
        `TikTok did not authorize this login (${safeErrorCode(upstreamError)}). ` +
        'Nothing was changed; run login again and approve the consent screen.',
    };
  }

  const state = params.get('state');
  if (state === null) {
    if (requireState) {
      return {
        ok: false,
        message:
          'The redirect carried no state parameter, so it cannot be tied to this ' +
          'login. Nothing was changed; run login again.',
      };
    }
  } else if (!constantTimeEquals(state, expectedState)) {
    return {
      ok: false,
      message:
        'The redirect state does not match the one this login generated — it ' +
        'belongs to a different (or older) login attempt. Nothing was changed; ' +
        'run login again.',
    };
  }

  const code = params.get('code');
  if (code === null || code === '') {
    return {
      ok: false,
      message: 'The redirect carried no authorization code. Run login again.',
    };
  }
  // `URLSearchParams` already percent-decoded exactly once (AUTH.md § 1.1).
  registerSecret(code);
  return { ok: true, code };
}

interface CallbackSink {
  readonly handler: CallbackHandler;
  /** Resolves once, with whatever the single accepted callback carried. */
  readonly received: Promise<CallbackResult>;
  /** Install the `state` to compare against; called right after `buildAuthUrl`. */
  arm(state: string): void;
}

/**
 * The single-accept redirect handler (CC-A9).
 *
 * After the navigation gate, the latch flips before the exchange. A callback that fails
 * validation still consumes the attempt: an authorization code that reached this
 * process is spent whether or not the exchange succeeded.
 */
export function createCallbackSink(): CallbackSink {
  let settle: ((result: CallbackResult) => void) | undefined;
  const received = new Promise<CallbackResult>((resolve) => {
    settle = resolve;
  });
  let expectedState: string | undefined;
  let consumed = false;

  const handler: CallbackHandler = (req) => {
    let target: URL;
    try {
      target = new URL(req.url, `http://${LOOPBACK_HOST}`);
    } catch {
      return PAGE_NOT_FOUND;
    }
    if (target.pathname !== CALLBACK_PATH && target.pathname !== '/callback') {
      return PAGE_NOT_FOUND;
    }
    if (req.method !== 'GET') return PAGE_BAD_METHOD;
    if (consumed) return PAGE_ALREADY;
    if (req.crossSiteNavigation === true) {
      const states = target.searchParams.getAll('state');
      if (
        expectedState === undefined ||
        states.length !== 1 ||
        !constantTimeEquals(states[0] ?? '', expectedState)
      )
        return PAGE_FORBIDDEN;
    }
    consumed = true;

    const result: CallbackResult =
      expectedState === undefined
        ? {
            ok: false,
            message: 'A redirect arrived before this login asked for one.',
          }
        : parseCallbackQuery(target.searchParams, expectedState, true);
    settle?.(result);
    return result.ok ? PAGE_OK : PAGE_FAILED;
  };

  return {
    handler,
    received,
    arm(state: string) {
      expectedState = state;
    },
  };
}

/**
 * The request line as {@link CallbackRequest} promises it: two strings.
 *
 * `node:http` types `method` and `url` as optional on `IncomingMessage` — it
 * fills both in before it emits `request`, and llhttp has already rejected
 * anything it could not parse, so the server never hands them over absent. The
 * handler contract (`cli/index.ts:53-57`) is stricter than the type, and this is
 * the one place that closes the gap. It closes it with a total conversion rather
 * than a validation that could never answer: a request line that is not there
 * reads as `GET /`, which {@link createCallbackSink} answers with the not-found
 * page — the same answer every other unrecognized request gets, so the absent
 * case cannot be mistaken for a redirect. Split out of the listener so it is
 * testable the way {@link browserCommand} is.
 */
export function callbackRequest(
  method: string | undefined,
  url: string | undefined,
): CallbackRequest {
  return { method: method ?? 'GET', url: url ?? '/' };
}

/** The default listener: a `node:http` server, bound to loopback only. */
export function nodeListen(): ListenFn {
  return async (handler, opts) => {
    const server = createServer((req, res) => {
      // Use the actual socket port even when the caller requested port zero.
      const port = req.socket.localPort;
      const authority = port === 80 ? LOOPBACK_HOST : LOOPBACK_HOST + ':' + String(port);
      const hosts = req.headersDistinct['host'];
      const origins = req.headersDistinct['origin'];
      const site = req.headers['sec-fetch-site'];
      const crossSite = site === 'cross-site';
      // A real OAuth redirect can be a cross-site document navigation. Its
      // state is checked in the sink before consuming the login attempt.
      const allowed =
        port !== undefined &&
        hosts?.length === 1 &&
        (hosts[0] === authority || (port === 80 && hosts[0] === LOOPBACK_HOST + ':80')) &&
        (origins === undefined ||
          (origins.length === 1 && origins[0] === 'http://' + authority)) &&
        (site === undefined ||
          site === 'none' ||
          site === 'same-origin' ||
          (crossSite &&
            req.headers['sec-fetch-mode'] === 'navigate' &&
            req.headers['sec-fetch-dest'] === 'document'));
      const reply = allowed
        ? handler({
            ...callbackRequest(req.method, req.url),
            crossSiteNavigation: crossSite,
          })
        : PAGE_FORBIDDEN;
      res.writeHead(reply.status, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(reply.body);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port, opts.host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    return {
      port: boundPortOf(server.address(), opts.port),
      close: () =>
        new Promise<void>((resolve) => {
          // Browsers keep the redirect connection alive; without this the close
          // would wait for the keep-alive timeout and the CLI would look hung.
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    };
  };
}

type BindOutcome =
  | { readonly kind: 'bound'; readonly server: LoopbackServer }
  | { readonly kind: 'manual'; readonly message: string }
  | { readonly kind: 'failed'; readonly message: string };

/**
 * Bind the callback listener (CC-A8).
 *
 * With `TT_REDIRECT_PORT` set the pin is a promise to the user — a busy port is
 * a hard failure naming the variable, never a silent move to another port. With
 * no pin the bind is ephemeral (port 0), and a failure degrades to manual paste
 * rather than ending the login.
 */
export async function bindCallback(
  deps: CliDeps,
  settings: Settings,
  handler: CallbackHandler,
): Promise<BindOutcome> {
  const listen = deps.listen ?? nodeListen();
  const pinned = settings.redirectPort;
  try {
    const server = await listen(handler, { host: LOOPBACK_HOST, port: pinned ?? 0 });
    return { kind: 'bound', server };
  } catch (err) {
    const reason = errorMessage(err);
    if (pinned !== undefined) {
      return {
        kind: 'failed',
        message:
          `TT_REDIRECT_PORT pins the redirect to ${LOOPBACK_HOST}:${String(pinned)}, ` +
          `but that port could not be bound (${reason}). Free the port, point ` +
          `TT_REDIRECT_PORT at a free one, or run "${CLI_NAME} login --manual" and ` +
          'paste the redirect by hand.',
      };
    }
    return {
      kind: 'manual',
      message:
        `No local port could be bound for the redirect (${reason}); ` +
        'falling back to manual paste.',
    };
  }
}

// ---------------------------------------------------------------------------
// manual paste (CC-A10)
// ---------------------------------------------------------------------------

/**
 * Percent-decode a pasted bare code exactly once, and only when it still looks
 * encoded: TikTok's codes routinely end in `%2A`, but a terminal paste out of a
 * browser's address bar is often already decoded, and decoding twice would
 * corrupt a code that legitimately contains a `%`.
 */
export function decodeOnce(raw: string): string {
  if (!/%[0-9A-Fa-f]{2}/.test(raw)) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Accept either the full redirect URL or the bare `code` value (CC-A10). Any
 * other paste — a fragment of a URL, a shell command, two values at once — is
 * rejected with the two shapes spelled out rather than half-parsed.
 */
export function parsePastedRedirect(
  input: string,
  expectedState: string,
): CallbackResult {
  const text = input.trim();
  if (text === '') {
    return { ok: false, message: 'Nothing was pasted. Run login again.' };
  }
  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return {
        ok: false,
        message:
          'That is not a valid URL. Paste the full redirect URL, or just the code.',
      };
    }
    return parseCallbackQuery(url.searchParams, expectedState, false);
  }
  if (/[\s?&=#]/.test(text)) {
    return {
      ok: false,
      message:
        'That is neither a redirect URL nor a bare code. Paste the whole ' +
        `${LOOPBACK_HOST} URL the browser was sent to, or only the value of its ` +
        'code parameter.',
    };
  }
  const code = decodeOnce(text);
  registerSecret(code);
  return { ok: true, code };
}

/**
 * The human text of a thrown value.
 *
 * `catch` binds `unknown`, so the non-`Error` arm is not a defensive nicety: a
 * seam is free to reject with a bare errno, and the diagnostic has to carry it
 * rather than print `[object Object]`. One shared conversion instead of a copy
 * per `catch`, so that both arms are decided where they are reachable — the
 * `Error` arm by the bind failure at `test/login.test.ts:526`, the other by the
 * listener that rejects with a bare `'EACCES'` at `test/login.test.ts:552`.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function waitForCallback(
  io: CliIo,
  redirectUri: string,
  received: Promise<CallbackResult>,
): Promise<CallbackResult> {
  io.err(`Waiting for the redirect on ${redirectUri} … (Ctrl-C to abort)\n`);
  return await received;
}
