/**
 * `tiktok-mcp-ai login` — the one interactive command: OAuth 2.0 authorization
 * code + PKCE against TikTok's Login Kit, and its inverse, `--revoke`.
 *
 * Spec: AUTH.md § 1 (the flow), § 2 (scopes), § 4 (revoke), CONFIGURATION.md
 * § Journal, CORNER-CASES.md CC-A8 (loopback redirect), CC-A9 (single accept),
 * CC-A10 (manual paste), CC-A11 (overwrite confirmation), CC-A13 (hex PKCE),
 * CC-F2 (presence-based env precedence).
 *
 * Design notes:
 *
 * - **The redirect is a wildcard-port loopback.** TikTok registers the shape
 *   `http://127.0.0.1:<any port>/callback/` once; every login binds an ephemeral
 *   port and sends that exact shape, trailing slash included, byte-identical in
 *   the authorize URL and in the token exchange. Nothing here ever invents
 *   another shape — an unregistered `redirect_uri` fails on TikTok's screen,
 *   minutes after the mistake was made (CC-A8).
 * - **Exactly one authorization response is consumed.** The callback server
 *   flips a latch on the first eligible hit to `/callback/`; every later hit gets a
 *   static "already handled" page and is never exchanged — including when the
 *   first exchange failed. A replayed `code` is a spent `code` (CC-A9).
 * - **`state` is compared in constant time**, length-safely, with
 *   `crypto.timingSafeEqual` over the UTF-8 bytes.
 * - **Nothing secret is printed.** The authorization `code`, the PKCE verifier
 *   and every token are registered with `core/redact` the moment they exist;
 *   the success summary prints `open_id`, display name, scopes and expiries.
 *   `state` is registered too — but only *after* the authorize URL has been
 *   shown, because that URL legitimately contains it and must stay usable.
 * - **Progress goes to stderr, the result to stdout.** `login`'s stdout is the
 *   summary and nothing else, so it stays greppable when the prompts and the
 *   waiting notice are piped away.
 */

import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { cancelRevokedPublishes } from '../mcp/schedule.js';
import { getLoginDisplayName } from '../api/user.js';
import { buildServerRuntime, type LookupFn } from '../runtime.js';
import type { Clock } from '../core/clock.js';
import {
  envKeyFor,
  normalizeProfileName,
  persistProfilePatch,
  readProfile,
  type ProfileCredentials,
} from '../core/config.js';
import { withEnvLock } from '../core/env-lock.js';
import { isTikTokError, TikTokError } from '../core/errors.js';
import type { Logger } from '../core/log.js';
import {
  type OAuthState,
  buildAuthUrl,
  exchangeCode,
  revokeToken,
  type RevokeOutcome,
  type TokenSet,
} from '../core/oauth.js';
import { registerSecret } from '../core/redact.js';
import {
  DEFAULT_PROFILE,
  resolveEnabledPackages,
  type Settings,
  type ToolPackage,
} from '../core/settings.js';
import {
  cliIo,
  CLI_NAME,
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_USAGE,
  type CliDeps,
  type CliIo,
  type LoopbackServer,
} from './index.js';
import { ask } from './prompt.js';
import { openBrowserOf } from './login-browser.js';
import {
  CALLBACK_PATH,
  LOOPBACK_HOST,
  bindCallback,
  createCallbackSink,
  errorMessage,
  parsePastedRedirect,
  waitForCallback,
} from './login-callback.js';

export {
  browserCommand,
  spawnDetached,
  defaultOpenBrowser,
  openBrowserOf,
} from './login-browser.js';
export {
  constantTimeEquals,
  parseCallbackQuery,
  createCallbackSink,
  callbackRequest,
  nodeListen,
  decodeOnce,
  parsePastedRedirect,
} from './login-callback.js';

// ---------------------------------------------------------------------------
// constants
// ---------------------------------------------------------------------------

/**
 * The port used in the printed `redirect_uri` when nothing is listening —
 * manual-paste mode with no `TT_REDIRECT_PORT` pin. Any port matches the
 * registered wildcard shape; a fixed one keeps the URL the user pastes into
 * the browser identical to the one the exchange sends.
 */
const MANUAL_FALLBACK_PORT = 8000;

/** The scope every profile needs before any user-facing tool can work. */
const BASIC_SCOPE = 'user.info.basic';

/** The journal file name; it is a sibling of the env file (CONFIGURATION.md). */
const JOURNAL_FILE = 'journal.ndjson';

/**
 * Least-privilege scope set per tool package (TOOLS.md § 2 scope column).
 *
 * `TT_LOGIN_SCOPES`' documented default is "derived from the enabled packages",
 * and this is that derivation. `auth` needs nothing: its tools only read local
 * state. `user` takes the three read scopes its optional fields need, because a
 * profile that cannot answer `tiktok_get_user_info` in full is a re-login the
 * user did not expect.
 *
 * Exported for the drift gate in `test/manifest.test.ts`: a tool registered
 * with a scope this table does not grant would authorize a login that cannot
 * call it — a failure that only shows up against the live API, long after the
 * commit that caused it.
 */
export const PACKAGE_SCOPES: Readonly<Record<ToolPackage, readonly string[]>> =
  Object.freeze({
    auth: Object.freeze([]),
    user: Object.freeze(['user.info.basic', 'user.info.profile', 'user.info.stats']),
    video: Object.freeze(['video.list']),
    publish: Object.freeze(['video.publish']),
    'publish-write': Object.freeze(['video.publish', 'video.upload']),
    analytics: Object.freeze(['video.list']),
    embed: Object.freeze([]),
  });

/**
 * Canonical scope order for everything this command prints or requests, so two
 * runs with the same selection produce byte-identical output. It is also the
 * closed set of scopes this server knows: the drift gate in
 * `test/manifest.test.ts` rejects anything outside it, which is what catches a
 * typo in a scope string — TikTok answers an unknown scope with a generic
 * authorization failure that looks like a dozen other problems.
 */
export const SCOPE_ORDER: readonly string[] = [
  'user.info.basic',
  'user.info.profile',
  'user.info.stats',
  'video.list',
  'video.publish',
  'video.upload',
];

// ---------------------------------------------------------------------------
// flags
// ---------------------------------------------------------------------------

interface LoginFlags {
  profile?: string;
  scopes?: readonly string[];
  force: boolean;
  manual: boolean;
  noBrowser: boolean;
  revoke: boolean;
  purgeJournal: boolean;
  help: boolean;
}

type ParseResult =
  | { readonly ok: true; readonly flags: LoginFlags }
  | { readonly ok: false; readonly message: string };

export function loginUsage(): string {
  return [
    `Usage: ${CLI_NAME} login [options]`,
    '',
    'Options:',
    '  --profile <name>   profile to authorize (default: TT_LOCK_PROFILE, else',
    '                     TT_ACTIVE_PROFILE, else DEFAULT)',
    '  --scopes <csv>     scopes to request (default: TT_LOGIN_SCOPES, else derived',
    '                     from TT_TOOL_PACKAGES)',
    '  --force            replace existing credentials without asking',
    '  --manual           skip the loopback listener and paste the redirect by hand',
    '  --no-browser       print the authorization URL instead of opening a browser',
    '  --revoke           revoke this profile and clear its tokens (keeps the journal)',
    '  --purge-journal    with --revoke: also delete the local publish journal',
    '  -h, --help         show this help',
    '',
  ].join('\n');
}

/**
 * Parse `login`'s arguments. Both `--flag value` and `--flag=value` are
 * accepted; an unknown flag is an error rather than something ignored, so a
 * typo can never silently request the wrong scopes.
 */
export function parseLoginArgs(argv: readonly string[]): ParseResult {
  const flags: LoginFlags = {
    force: false,
    manual: false,
    noBrowser: false,
    revoke: false,
    purgeJournal: false,
    help: false,
  };

  // Iterated through `entries()` rather than by index: `argv[i]` under
  // `noUncheckedIndexedAccess` is `string | undefined` however tightly the loop
  // bounds it, and guarding that would be a branch nothing can ever take.
  // `consumed` is the index a `--flag value` pair ate — the one lookahead where
  // the `| undefined` is real, because the value may be past the end.
  let consumed = -1;
  for (const [i, arg] of argv.entries()) {
    if (i === consumed) continue;
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);

    const takesValue = name === '--profile' || name === '--scopes';
    // Empty rather than `undefined`: only the `takesValue` arm assigns, and it
    // returns before it can assign anything empty, so the two cases that read
    // `value` below need no fallback for a state they cannot be reached in.
    let value = '';
    if (takesValue) {
      if (inline === undefined) consumed = i + 1;
      const given = inline ?? argv[consumed];
      // `--profile --force` is a missing value, not a profile named "--force".
      const flagLike = inline === undefined && given?.startsWith('-') === true;
      if (given === undefined || given === '' || flagLike) {
        return { ok: false, message: `${name} needs a value.` };
      }
      value = given;
    } else if (inline !== undefined) {
      return { ok: false, message: `${name} does not take a value.` };
    }

    switch (name) {
      case '--profile':
        // Checked here so a malformed name is the usage error it is (exit 2),
        // not a login that ran and failed.
        try {
          flags.profile = normalizeProfileName(value);
        } catch (err) {
          return { ok: false, message: describeError(err) };
        }
        break;
      case '--scopes':
        flags.scopes = splitScopes(value);
        break;
      case '--force':
        flags.force = true;
        break;
      case '--manual':
        flags.manual = true;
        break;
      case '--no-browser':
        flags.noBrowser = true;
        break;
      case '--revoke':
        flags.revoke = true;
        break;
      case '--purge-journal':
        flags.purgeJournal = true;
        break;
      case '-h':
      case '--help':
        flags.help = true;
        break;
      default:
        return { ok: false, message: `Unknown option ${JSON.stringify(arg)}.` };
    }
  }

  if (flags.scopes !== undefined && flags.scopes.length === 0) {
    return { ok: false, message: '--scopes needs at least one scope.' };
  }
  if (flags.purgeJournal && !flags.revoke) {
    return {
      ok: false,
      message: '--purge-journal only applies together with --revoke.',
    };
  }
  return { ok: true, flags };
}

function splitScopes(csv: string): readonly string[] {
  return [...new Set(csv.split(',').map((s) => s.trim()))].filter((s) => s !== '');
}

/** Scopes in canonical order; anything unrecognized keeps its relative order. */
function orderScopes(scopes: Iterable<string>): string[] {
  const set = new Set(scopes);
  const known = SCOPE_ORDER.filter((scope) => set.has(scope));
  const extra = [...set].filter((scope) => !SCOPE_ORDER.includes(scope));
  return [...known, ...extra];
}

/**
 * Which scopes to request: `--scopes` wins, then `TT_LOGIN_SCOPES`, else the
 * least-privilege union of the enabled packages (AUTH.md § 2).
 */
export function resolveScopes(
  flags: Pick<LoginFlags, 'scopes'>,
  settings: Settings,
): string[] {
  if (flags.scopes !== undefined) return orderScopes(flags.scopes);
  if (settings.loginScopes !== undefined && settings.loginScopes.length > 0) {
    return orderScopes(settings.loginScopes);
  }
  const derived = new Set<string>();
  for (const pkg of resolveEnabledPackages(settings)) {
    for (const scope of PACKAGE_SCOPES[pkg]) derived.add(scope);
  }
  if (derived.size === 0) {
    throw new TikTokError({
      kind: 'config',
      code: 'no_scopes_selected',
      message:
        'The enabled tool packages need no TikTok scopes, so there is nothing to ' +
        'authorize.',
      remediation: `Widen TT_TOOL_PACKAGES, or run ${CLI_NAME} login --scopes ${BASIC_SCOPE}.`,
    });
  }
  return orderScopes(derived);
}

// ---------------------------------------------------------------------------
// journal (CONFIGURATION.md § Journal)
// ---------------------------------------------------------------------------

/**
 * The journal and its single rotation, both siblings of the resolved env file —
 * the same rule `--purge-journal` needs and the journal writer will use.
 */
export function journalPaths(envFilePath: string): readonly [string, string] {
  const dir = dirname(envFilePath);
  return [join(dir, JOURNAL_FILE), join(dir, `${JOURNAL_FILE}.1`)];
}

async function purgeJournal(envFilePath: string): Promise<string[]> {
  const removed: string[] = [];
  for (const path of journalPaths(envFilePath)) {
    try {
      await rm(path);
      removed.push(path);
    } catch {
      // Absent (the common case) or unreadable: either way there is nothing to
      // delete, and a revoke must not fail over a journal file.
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------
// output
// ---------------------------------------------------------------------------

function describeError(error: unknown): string {
  if (isTikTokError(error)) {
    return error.remediation === undefined
      ? error.message
      : `${error.message}\n${error.remediation}`;
  }
  return errorMessage(error);
}

/** How an existing profile is named in the overwrite prompt (CC-A11). */
function describeAccount(credentials: ProfileCredentials): string {
  const openId = credentials.openId;
  const scopes = credentials.scopes ?? [];
  const who =
    openId === undefined ? 'an account with no open_id on file' : `open_id ${openId}`;
  return scopes.length === 0 ? who : `${who}, scopes ${scopes.join(', ')}`;
}

/**
 * The display name behind the freshly issued token — one probe, best effort.
 *
 * It is cosmetic: a failure (no `user.info.basic` in the grant, a network hiccup)
 * costs the summary a friendly name and nothing else, so it also does not spend
 * the read-retry ladder.
 */
async function probeDisplayName(
  tokens: TokenSet,
  ctx: LoginContext,
): Promise<string | undefined> {
  const { settings, clock, logger, lookup } = ctx;
  if (!tokens.scopes.includes(BASIC_SCOPE)) return undefined;
  try {
    return await getLoginDisplayName(tokens.accessToken, {
      timeoutMs: settings.timeoutMs,
      clock,
      logger,
      lookup,
    });
  } catch (err) {
    logger.warn('the display-name probe after login failed; the summary omits the name', {
      reason: errorMessage(err),
    });
    return undefined;
  }
}

/**
 * Which tool packages this grant actually enables (TOOLS.md § 6 item 4).
 *
 * `tiktok_get_auth_status` reports the same availability and the
 * `[UNAVAILABLE: …]` description markers say it a third time, but the loop only
 * closes if `login` says it too: a partial grant is discovered at the one moment
 * the operator is still at the terminal and can re-run with the missing scope.
 *
 * Only the *enabled* packages are listed — a tool that is not registered is not
 * a gap anyone has — and the scopes named are the ones still missing, not the
 * whole requirement, so the line is the command to run next.
 */
function packageMatrix(settings: Settings, granted: readonly string[]): string[] {
  const enabled = resolveEnabledPackages(settings);
  if (enabled.length === 0) return [];

  const held = new Set(granted);
  const width = Math.max(...enabled.map((pkg) => pkg.length));

  return enabled.map((pkg) => {
    const missing = PACKAGE_SCOPES[pkg].filter((scope) => !held.has(scope));
    const state =
      missing.length === 0 ? 'ready' : `needs ${orderScopes(missing).join(', ')}`;
    return `    ${pkg.padEnd(width)}  ${state}`;
  });
}

function summary(
  profile: string,
  tokens: TokenSet,
  requested: readonly string[],
  displayName: string | undefined,
  envFilePath: string,
  settings: Settings,
): string {
  const granted = orderScopes(tokens.scopes);
  const missing = requested.filter((scope) => !tokens.scopes.includes(scope));
  const account =
    displayName === undefined
      ? `open_id ${tokens.openId}`
      : `${displayName} (open_id ${tokens.openId})`;
  const lines = [
    `Authorized profile ${profile}.`,
    `  account:        ${account}`,
    `  granted scopes: ${granted.join(', ')}`,
  ];
  if (missing.length > 0) {
    lines.push(`  not granted:    ${missing.join(', ')}`);
  }
  lines.push(
    `  access token:   expires ${tokens.accessExpiresAt}`,
    `  refresh token:  expires ${tokens.refreshExpiresAt}`,
    `  credentials:    ${envFilePath}`,
  );
  const matrix = packageMatrix(settings, granted);
  if (matrix.length > 0) {
    lines.push('  tool packages:', ...matrix);
  }
  if (missing.length > 0) {
    lines.push(
      '',
      'A partial grant is normal — TikTok lets the user deselect scopes on the',
      'consent screen. Tools needing the missing scopes stay unavailable until a',
      'later login grants them.',
    );
  }
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// the command
// ---------------------------------------------------------------------------

/** Everything both `login` and `login --revoke` resolve before they diverge. */
interface LoginContext {
  readonly oauth: OAuthState;
  readonly envFilePath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly settings: Settings;
  readonly profile: string;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly existing: ProfileCredentials;
  /**
   * The DNS seam every outbound request of this run gets (SECURITY.md § DNS
   * resolve-and-pin): `undefined` when `TT_DNS_PIN=0` or Node's environment
   * proxy owns resolution.
   */
  readonly lookup: LookupFn | undefined;
}

/**
 * `login`'s process seams: the shared {@link CliDeps} plus the resolver the
 * resolve-and-pin switch hands out when it is on (`node:dns`'s `lookup` by
 * default). A test injects a fixed answer so no real resolver is consulted.
 */
export interface LoginDeps extends CliDeps {
  lookup?: LookupFn;
}

async function resolveContext(
  deps: LoginDeps,
  profileFlag?: string,
): Promise<LoginContext> {
  const {
    envFilePath,
    snapshot,
    env,
    settings,
    clock,
    log: logger,
    runtime,
    lookup,
  } = await buildServerRuntime(deps.env ?? process.env, {
    clock: deps.clock,
    logger: deps.logger,
    lookup: deps.lookup,
  });
  // The same default `doctor` and the server use: a locked installation logs in
  // the locked account unless told otherwise.
  const profile = normalizeProfileName(
    profileFlag ?? settings.lockProfile ?? settings.activeProfile,
  );

  // The app credentials are per installation, so they are read from the default
  // profile — which also produces the right `missing_credentials` error before a
  // browser is ever opened. A profile that does not exist yet is the normal
  // first-login case and carries no tokens.
  const app = readProfile(DEFAULT_PROFILE, snapshot, env);
  let existing = app;
  if (profile !== DEFAULT_PROFILE) {
    try {
      existing = readProfile(profile, snapshot, env);
    } catch (err) {
      if (!isTikTokError(err) || err.code !== 'unknown_profile') throw err;
      existing = { clientKey: app.clientKey, clientSecret: app.clientSecret };
    }
  }
  return {
    envFilePath,
    env,
    settings,
    profile,
    clock,
    logger,
    existing,
    lookup,
    oauth: runtime.state.oauth,
  };
}

/** `login --revoke` (AUTH.md § 4): tokens go, the journal stays unless asked. */
async function runRevoke(
  ctx: LoginContext,
  flags: LoginFlags,
  deps: CliDeps,
  io: CliIo,
): Promise<number> {
  const outcome = await revokeToken(ctx.oauth, ctx.profile, {
    clock: ctx.clock,
    logger: ctx.logger,
    env: ctx.env,
    settings: ctx.settings,
    timeoutMs: ctx.settings.timeoutMs,
    rename: deps.rename,
    ...(ctx.lookup === undefined ? {} : { lookup: ctx.lookup }),
  });
  if (!outcome.cleared) {
    // The tokens are still on disk. Saying "cleared" here would send the user
    // away believing this machine is logged out, so the message states both
    // halves separately and the exit code fails. The journal is left alone —
    // even with --purge-journal — so a rerun of the same command finishes the
    // whole job rather than half of it.
    io.err(
      `${describeUpstream(outcome.upstream, ctx.profile)}, but its credentials were ` +
        `NOT cleared from ${outcome.envFilePath}: the file could not be rewritten.\n` +
        `Fix: make ${outcome.envFilePath} writable (check its permissions and the ` +
        `free disk space) and run "${CLI_NAME} login --revoke${profileArg(ctx.profile)}" ` +
        `again, or delete the profile's token keys (${envKeyFor(ctx.profile, 'accessToken')} ` +
        'and its siblings) from the file by hand.\n',
    );
    if (flags.purgeJournal) io.err('The publish journal was not purged.\n');
    return EXIT_FAILURE;
  }
  io.out(
    `Revoked profile ${ctx.profile}; its tokens were cleared from ${ctx.envFilePath}.\n`,
  );

  try {
    const cancelled = await cancelRevokedPublishes(ctx.clock, ctx.profile, {
      envFile: ctx.envFilePath,
      logger: ctx.logger,
    });
    if (cancelled > 0) io.out(`Cancelled pending publishes: ${String(cancelled)}.\n`);
  } catch {
    io.err(
      'The tokens were cleared, but the publish schedule could not be updated. Stop run-queue and check schedule.json before signing in again.\n',
    );
    if (flags.purgeJournal) io.err('The publish journal was not purged.\n');
    return EXIT_FAILURE;
  }

  if (flags.purgeJournal) {
    const removed = await purgeJournal(ctx.envFilePath);
    io.out(
      removed.length === 0
        ? 'No publish journal was found; nothing to purge.\n'
        : `Purged the publish journal (${removed.join(', ')}).\n`,
    );
  } else {
    io.out(
      `The publish journal was kept (${journalPaths(ctx.envFilePath)[0]}); ` +
        'add --purge-journal to delete it as well.\n',
    );
  }
  return EXIT_OK;
}

/** The upstream half of a revoke whose local clear failed, as one clause. */
function describeUpstream(upstream: RevokeOutcome['upstream'], profile: string): string {
  switch (upstream) {
    case 'revoked':
      return `TikTok revoked the access token of profile ${profile}`;
    case 'unconfirmed':
      return `TikTok did not confirm the revocation of profile ${profile}`;
    case 'none':
      return `Profile ${profile} had no access token to revoke upstream`;
  }
}

/** The `--profile` argument that reruns a command for `profile`, if it is not the default. */
function profileArg(profile: string): string {
  return profile === DEFAULT_PROFILE ? '' : ` --profile ${profile}`;
}

/**
 * The CC-A11 guard: never replace credentials the user did not mean to lose.
 *
 * @returns `undefined` to go ahead, otherwise the exit code to stop with —
 *   usage when there is no terminal to ask on, failure when the user said no.
 */
async function confirmOverwrite(
  ctx: LoginContext,
  flags: LoginFlags,
  deps: CliDeps,
  io: CliIo,
): Promise<number | undefined> {
  const { existing } = ctx;
  if (existing.accessToken === undefined && existing.refreshToken === undefined)
    return undefined;
  if (flags.force) return undefined;

  const who = describeAccount(existing);
  if (!io.isTTY) {
    io.err(
      `Profile ${ctx.profile} already holds credentials (${who}). ` +
        'Re-run with --force to replace them.\n',
    );
    return EXIT_USAGE;
  }
  const answer = await ask(
    deps,
    `Replace the credentials of profile ${ctx.profile} (${who})? [y/N] `,
  );
  if (/^y(es)?$/i.test(answer.trim())) return undefined;
  io.err('Aborted; nothing was changed.\n');
  return EXIT_FAILURE;
}

/** The authorization half: consent, callback (or paste), exchange. */
async function authorize(
  ctx: LoginContext,
  flags: LoginFlags,
  deps: CliDeps,
  io: CliIo,
  scopes: readonly string[],
): Promise<{ readonly ok: true; readonly tokens: TokenSet } | { readonly ok: false }> {
  const sink = createCallbackSink();
  let server: LoopbackServer | undefined;
  let manual = flags.manual;

  if (!manual) {
    const outcome = await bindCallback(deps, ctx.settings, sink.handler);
    if (outcome.kind === 'failed') {
      io.err(`${outcome.message}\n`);
      return { ok: false };
    }
    if (outcome.kind === 'manual') {
      io.err(`${outcome.message}\n`);
      manual = true;
    } else {
      server = outcome.server;
    }
  }

  try {
    const port = server?.port ?? ctx.settings.redirectPort ?? MANUAL_FALLBACK_PORT;
    const redirectUri = `http://${LOOPBACK_HOST}:${String(port)}${CALLBACK_PATH}`;
    const { url, state, verifier } = buildAuthUrl({
      clientKey: ctx.existing.clientKey,
      scopes: [...scopes],
      redirectUri,
      settings: ctx.settings,
      randomBytes: deps.randomBytes,
    });

    // `state` is a secret from the moment it exists: any *other* line that ever
    // interpolates it — an error message, a log field — must come out masked.
    registerSecret(state);
    sink.arm(state);

    io.err(`Authorizing profile ${ctx.profile} for: ${scopes.join(', ')}\n`);
    // The one line that must survive redaction verbatim: a masked authorize URL
    // is not an authorize URL. See `CliIo.errRaw`.
    io.errRaw(`\nOpen this URL to authorize:\n\n  ${url}\n\n`);
    if (!manual && !flags.noBrowser) {
      try {
        await openBrowserOf(deps)(url);
      } catch {
        io.err('A browser could not be opened; open the URL above by hand.\n');
      }
    }

    let pasted: string | undefined;
    if (manual) {
      try {
        pasted = await ask(
          deps,
          `Paste the ${redirectUri} URL you were redirected to (or just the code): `,
        );
      } catch {
        io.err('No redirect URL was pasted (the input ended); nothing was changed.\n');
        return { ok: false };
      }
    }
    const result =
      pasted === undefined
        ? await waitForCallback(io, redirectUri, sink.received)
        : parsePastedRedirect(pasted, state);

    if (!result.ok) {
      io.err(`${result.message}\n`);
      return { ok: false };
    }

    const tokens = await exchangeCode({
      clientKey: ctx.existing.clientKey,
      clientSecret: ctx.existing.clientSecret,
      code: result.code,
      verifier,
      redirectUri,
      settings: ctx.settings,
      timeoutMs: ctx.settings.timeoutMs,
      clock: ctx.clock,
      logger: ctx.logger,
      ...(ctx.lookup === undefined ? {} : { lookup: ctx.lookup }),
    });
    return { ok: true, tokens };
  } finally {
    await server?.close();
  }
}

/** Write the new token set, then drop the in-process cache so it is re-read. */
async function persist(
  ctx: LoginContext,
  tokens: TokenSet,
  deps: CliDeps,
): Promise<void> {
  const { settings } = ctx;
  const written = await withEnvLock(
    ctx.envFilePath,
    async () =>
      await persistProfilePatch(
        ctx.envFilePath,
        ctx.profile,
        {
          accessToken: tokens.accessToken,
          accessExpiresAt: tokens.accessExpiresAt,
          refreshToken: tokens.refreshToken,
          refreshExpiresAt: tokens.refreshExpiresAt,
          openId: tokens.openId,
          scopes: tokens.scopes,
        },
        { clock: ctx.clock, logger: ctx.logger, rename: deps.rename },
      ),
    {
      waitMs: settings.envLockWaitMs,
      staleMs: settings.envLockStaleMs,
      heartbeatMs: settings.envLockHeartbeatMs,
      clock: ctx.clock,
      logger: ctx.logger,
    },
  );
  if (!written.persisted) {
    throw new TikTokError({
      kind: 'config',
      code: 'env_write_failed',
      message:
        `The tokens were issued but could not be written to ${ctx.envFilePath}, so ` +
        'this login did not stick.',
      remediation:
        'Check that the file and its directory are writable by this user, then run ' +
        'login again.',
    });
  }
  ctx.oauth.forget(ctx.profile);
}

/**
 * Run `login`.
 *
 * @returns The intended exit code: 0 on success, 2 for a usage error, 1 for a
 *   login that ran and failed.
 */
export async function runLogin(deps: LoginDeps = {}): Promise<number> {
  const io = cliIo(deps);
  const parsed = parseLoginArgs(deps.argv ?? []);
  if (!parsed.ok) {
    io.err(`${parsed.message}\n\n${loginUsage()}`);
    return EXIT_USAGE;
  }
  const flags = parsed.flags;
  if (flags.help) {
    io.out(loginUsage());
    return EXIT_OK;
  }

  try {
    const ctx = await resolveContext(deps, flags.profile);
    if (flags.revoke) return await runRevoke(ctx, flags, deps, io);
    const refused = await confirmOverwrite(ctx, flags, deps, io);
    if (refused !== undefined) return refused;

    const scopes = resolveScopes(flags, ctx.settings);
    const result = await authorize(ctx, flags, deps, io, scopes);
    if (!result.ok) return EXIT_FAILURE;

    await persist(ctx, result.tokens, deps);
    const displayName = await probeDisplayName(result.tokens, ctx);
    io.out(
      summary(
        ctx.profile,
        result.tokens,
        scopes,
        displayName,
        ctx.envFilePath,
        ctx.settings,
      ),
    );
    return EXIT_OK;
  } catch (err) {
    io.err(`${describeError(err)}\n`);
    return EXIT_FAILURE;
  }
}
