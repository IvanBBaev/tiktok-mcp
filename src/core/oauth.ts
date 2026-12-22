/**
 * OAuth 2.0 (Login Kit): PKCE, code exchange, refresh and revocation.
 *
 * The public OAuth entry point delegates authorization and code exchange
 * to oauth/authorization.ts. Refresh and revocation share the state here.
 *
 * 1. **PKCE is hand-rolled (CC-A13).** TikTok wants the `code_challenge` to be
 *    the **lowercase-hex** SHA-256 of the verifier, not RFC 7636's base64url. A
 *    stock PKCE library silently produces base64url and every exchange fails
 *    with `invalid_request`. The encoding exists in exactly one expression —
 *    `pkceChallenge` — so a flip is a one-line change if TikTok ever aligns
 *    with the RFC. AUTH.md § 2.1 pins the test vector.
 * 2. **Refresh is single-flight per profile, in-process and across processes**
 *    (CC-A2). TikTok rotates the refresh token on every use and the rotation
 *    grace window is unknown (probe P-3), so two concurrent refreshes with the
 *    same token must be assumed to brick one of them. In-process callers
 *    coalesce onto one promise; the winner takes `withEnvLock` for the *whole*
 *    critical section — re-read, network call, adopt, persist — per
 *    ARCHITECTURE § 7.3.
 * 3. **The rotated refresh token is persisted before the new access token is
 *    used** (CC-A1). `ensureFreshAccessToken` does not return until the write
 *    has been attempted, so the only loss window is a crash between the
 *    endpoint's answer and the `rename`.
 * 4. **Degradation, never data loss** (CC-H3). A lock timeout or a failed
 *    write is a warning plus a degraded in-memory session; a valid token is
 *    never discarded and a tool call is never failed because a credential
 *    could not be *persisted*.
 *
 * House rules this module obeys:
 *
 * - **Time** flows through the injected `Clock`; `Date.now` is never called.
 * - **Randomness** flows through the injected `randomBytes` seam, so the
 *   authorize URL is reproducible in tests (TESTING.md determinism rule 4).
 * - **`fetch`** is reached only through `core/http`'s `oauthRequest`, which
 *   decodes the **flat** OAuth shape and never the `{data,error}` envelope
 *   (CC-A12).
 * - **Tokens are never logged.** Every token this module sees is handed to
 *   `registerSecret` the moment it exists, so a later stack trace or body
 *   snippet cannot carry it (SECURITY.md § 2.5). Log fields stay inside
 *   `core/redact`'s allowlist.
 */

import { systemClock, type Clock } from './clock.js';
import {
  envKeyFor,
  normalizeProfileName,
  persistProfilePatch,
  readEnvFile,
  readProfile,
  resolveEnvFilePath,
  type ProfileCredentials,
} from './config.js';
import { withEnvLock } from './env-lock.js';
import { isTikTokError, TikTokError } from './errors.js';
import { oauthRequest } from './http.js';
import { createLogger, type Logger } from './log.js';
import { registerSecret } from './redact.js';
import { loadSettings, type Settings } from './settings.js';

import {
  API_ORIGIN,
  TOKEN_PATH,
  originFor,
  requestOptions,
  toTokenSet,
  type CallSeams,
  type TokenSet,
  type RawTokenResponse,
} from './oauth/authorization.js';

export {
  type TokenSet,
  type BuildAuthUrlOptions,
  type ExchangeCodeOptions,
  pkceChallenge,
  buildAuthUrl,
  exchangeCode,
} from './oauth/authorization.js';

const REVOKE_PATH = '/v2/oauth/revoke/';

/** `ensureFreshAccessToken`'s dependency bag; only `clock` is in CONTRACTS.md. */
export interface RefreshDeps extends CallSeams {
  /**
   * Refresh even when the cached access token is outside the skew window. The
   * 401-replay path (ARCHITECTURE § 6) uses this for its one forced refresh.
   */
  force?: boolean;
  /** Overrides `process.env` for the credential read. Test seam. */
  env?: NodeJS.ProcessEnv;
  /**
   * `core/config`'s atomic-write seam, forwarded to `persistProfilePatch`. Test
   * seam: it is the only cross-platform way to exercise the "a valid token is
   * never discarded when the write fails" path (CC-H3).
   */
  rename?: (from: string, to: string) => Promise<void>;
}

/**
 * What `revokeToken` did, so the CLI reports it truthfully (AUTH.md § 4).
 *
 * `upstream` is `'none'` when there was no access token to send, `'revoked'`
 * when TikTok acknowledged the call and `'unconfirmed'` when it failed or was
 * refused. `cleared` is false when the env file could not be rewritten — the
 * token keys are then still on disk at `envFilePath`.
 */
export interface RevokeOutcome {
  readonly profile: string;
  readonly envFilePath: string;
  readonly upstream: 'none' | 'revoked' | 'unconfirmed';
  readonly cleared: boolean;
}

export type RevokeDeps = CallSeams & {
  /** Overrides `process.env` for the credential read. Test seam. */
  env?: NodeJS.ProcessEnv;
  /** `core/config`'s atomic-write seam, as on `RefreshDeps`. Test seam. */
  rename?: (from: string, to: string) => Promise<void>;
};

// ---------------------------------------------------------------------------
// in-memory credential state
// ---------------------------------------------------------------------------

/**
 * The adopted token set per profile. Replaced wholesale, never field by field,
 * so a reader can never observe a new access token paired with an old refresh
 * token (AUTH.md § 6).
 */
const adopted = new Map<string, TokenSet>();

/** In-flight refresh per profile — the in-process half of CC-A2. */
const inFlight = new Map<string, Promise<string>>();

/**
 * Every refresh token this process has **spent**, per profile.
 *
 * TikTok rotates on every use, so a spent token is dead. That matters because
 * credential precedence is presence-based and the *process environment wins*
 * over the env file (CC-F2) — an MCP client config that pins `TT_REFRESH_TOKEN`
 * inline keeps handing back the original token no matter how many times this
 * process rotates it, and re-reading would spend a dead token on every refresh.
 * Remembering the spent values lets the re-read prefer a token it has not
 * burned yet, without pretending to know which of two unknown tokens is newer.
 * It is every spent value, not only the last one: after two rotations the
 * pinned token is no longer the most recent spend, yet it is still dead. One
 * entry per refresh, so the set grows by one token a day at most.
 */
const spentTokens = new Map<string, Set<string>>();

/** Record `token` as spent for `profile`. */
function markSpent(profile: string, token: string): void {
  const set = spentTokens.get(profile);
  if (set === undefined) spentTokens.set(profile, new Set([token]));
  else set.add(token);
}

/**
 * Drop every cached token set. Exported for tests and for `cli/login`, which
 * rewrites credentials underneath a running process.
 */
export function resetTokenCache(): void {
  adopted.clear();
  inFlight.clear();
  spentTokens.clear();
}

/** A credential record read from disk, as a `TokenSet` when it is complete. */
function toCachedSet(creds: ProfileCredentials): TokenSet | undefined {
  if (
    creds.accessToken === undefined ||
    creds.accessExpiresAt === undefined ||
    creds.refreshToken === undefined ||
    creds.refreshExpiresAt === undefined
  ) {
    return undefined;
  }
  registerSecret(creds.accessToken);
  registerSecret(creds.refreshToken);
  return {
    accessToken: creds.accessToken,
    accessExpiresAt: creds.accessExpiresAt,
    refreshToken: creds.refreshToken,
    refreshExpiresAt: creds.refreshExpiresAt,
    openId: creds.openId ?? '',
    scopes: [...(creds.scopes ?? [])],
  };
}

/**
 * Whether `set`'s access token is still outside the proactive-refresh window.
 *
 * `accessExpiresAt` always parses: `toTokenSet` renders it with
 * `Date.prototype.toISOString`, and `toCachedSet` copies it from credentials
 * whose expiry `readProfile` has already put through the same `Date.parse`
 * (the `timestamp` guard in `core/config.ts`, CC-H2) — no exported entry point
 * takes a `TokenSet` from outside. Were an unparseable one ever to arrive,
 * `Date.parse` would yield `NaN`, and `NaN` compares false, so it would read
 * as "refresh now" rather than as "fresh for ever": the bare comparison already
 * says what a guard in front of it would.
 */
function isFresh(set: TokenSet, nowMs: number, skewS: number): boolean {
  return Date.parse(set.accessExpiresAt) - nowMs > skewS * 1_000;
}

// ---------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------

/**
 * The terminal "re-run login" error (TOOLS.md § 3.0, CC-A5/CC-A6).
 *
 * `cause` is required: this error is only ever raised because TikTok rejected
 * something, and the rejection is what a `--verbose` run needs to show.
 */
function authExpired(profile: string, cause: unknown): TikTokError {
  return new TikTokError({
    kind: 'auth',
    code: 'auth_expired',
    message:
      `TikTok rejected the token for account '${profile}' and automatic refresh failed. ` +
      `Ask the user to run: npx tiktok-mcp-ai login --profile ${profile}. ` +
      'Do not retry this call until re-login completes.',
    retryable: false,
    cause,
  });
}

/** Whether an `oauthRequest` failure is TikTok saying "this token is dead". */
function isInvalidGrant(error: unknown): boolean {
  return isTikTokError(error) && error.apiCode === 'invalid_grant';
}

// ---------------------------------------------------------------------------
// refresh (ARCHITECTURE § 7.3)
// ---------------------------------------------------------------------------

/** Everything one refresh attempt needs, resolved once per call. */
interface RefreshState {
  readonly profile: string;
  readonly envFilePath: string;
  readonly settings: Settings;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly env: NodeJS.ProcessEnv;
  readonly deps: RefreshDeps;
}

/** Read this profile's credentials straight from disk + process env. */
async function readFromDisk(state: RefreshState): Promise<ProfileCredentials> {
  const snapshot = await readEnvFile(state.envFilePath);
  return readProfile(state.profile, snapshot, state.env);
}

/** POST `grant_type=refresh_token` and validate the answer. */
async function callRefresh(
  state: RefreshState,
  creds: ProfileCredentials,
  refreshToken: string,
): Promise<TokenSet> {
  const origin = originFor(state.settings, API_ORIGIN);
  const raw = await oauthRequest<RawTokenResponse>(
    requestOptions({ ...state.deps, settings: state.settings }, origin, TOKEN_PATH, {
      client_key: creds.clientKey,
      client_secret: creds.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    }),
  );
  return toTokenSet(raw, state.clock.now());
}

/**
 * Persist a rotated token set. A failure is a warning, never a throw: the
 * session continues on the in-memory token (CC-H3, AUTH.md § 3.2).
 */
async function persist(state: RefreshState, set: TokenSet): Promise<void> {
  try {
    const { persisted } = await persistProfilePatch(
      state.envFilePath,
      state.profile,
      {
        accessToken: set.accessToken,
        accessExpiresAt: set.accessExpiresAt,
        refreshToken: set.refreshToken,
        refreshExpiresAt: set.refreshExpiresAt,
        openId: set.openId,
        scopes: set.scopes,
      },
      {
        clock: state.clock,
        logger: state.logger,
        ...(state.deps.rename === undefined ? {} : { rename: state.deps.rename }),
      },
    );
    if (!persisted) {
      state.logger.warn(
        'the refreshed credentials could not be written to the env file; this process ' +
          'continues on the in-memory token, but the next process will refresh again',
        { profile: state.profile, path: state.envFilePath },
      );
    }
  } catch (error) {
    state.logger.warn(
      'the refreshed credentials could not be written to the env file; this process ' +
        'continues on the in-memory token',
      {
        profile: state.profile,
        path: state.envFilePath,
        reason: error instanceof Error ? error.message : 'unknown',
      },
    );
  }
}

/**
 * Which refresh token to spend, given a fresh read of the file and the process
 * environment.
 *
 * The file is preferred — that is how a sibling process's rotation is picked
 * up. It is *not* preferred when it hands back the exact token this process
 * already burned, which is what happens when the value is pinned in the process
 * environment (it wins over the file by CC-F2 and never changes). In that case
 * the in-memory token from our own last rotation is the only live one left.
 *
 * With no refresh token on the file (and none pinned in the environment) there
 * is no login left to continue: another process ran `login --revoke` or the key
 * was removed by hand. The in-memory copy is then not a fallback — spending it
 * would write the tokens back and resurrect a profile the user logged out of.
 */
function pickRefreshToken(
  state: RefreshState,
  fromDisk: ProfileCredentials,
): string | undefined {
  if (fromDisk.refreshToken === undefined) return undefined;
  const spent = spentTokens.get(state.profile);
  const candidates = [fromDisk.refreshToken, adopted.get(state.profile)?.refreshToken];
  return (
    candidates.find((token) => token !== undefined && spent?.has(token) !== true) ??
    candidates.find((token) => token !== undefined)
  );
}

/**
 * Whether a token found on the file can stand in for the refresh that was about
 * to happen.
 *
 * Freshness alone settles it in the ordinary case. Under `force` it does not:
 * the caller is here because TikTok rejected the token this process already
 * holds (the 401 replay, ARCHITECTURE § 6), so finding the *same* token on disk
 * proves nothing — only a token some other process has since rotated to is
 * worth adopting instead of refreshing.
 */
function isUsableFromDisk(state: RefreshState, onDisk: TokenSet, nowMs: number): boolean {
  if (!isFresh(onDisk, nowMs, state.settings.tokenRefreshSkewS)) return false;
  if (state.deps.force !== true) return true;
  return onDisk.accessToken !== adopted.get(state.profile)?.accessToken;
}

/**
 * The critical section, run while holding the env-file lock.
 *
 * Step 1 of ARCHITECTURE § 7.3 — re-read first — is what makes a sibling
 * process's rotation free: if the file already holds a fresh access token,
 * this returns without spending a network call *or* a refresh-token use.
 */
async function refreshUnderLock(state: RefreshState): Promise<string> {
  const nowMs = state.clock.now();
  const fromDisk = await readFromDisk(state);
  const onDisk = toCachedSet(fromDisk);

  if (onDisk !== undefined && isUsableFromDisk(state, onDisk, nowMs)) {
    adopted.set(state.profile, onDisk);
    state.logger.debug('adopted a token another process had already refreshed', {
      profile: state.profile,
    });
    return onDisk.accessToken;
  }

  const refreshToken = pickRefreshToken(state, fromDisk);
  if (refreshToken === undefined) {
    // The login is gone from disk; stop serving its cached access token too.
    adopted.delete(state.profile);
    throw new TikTokError({
      kind: 'auth',
      code: 'auth_expired',
      message:
        `Account '${state.profile}' has no refresh token, so nothing can be refreshed. ` +
        `Ask the user to run: npx tiktok-mcp-ai login --profile ${state.profile}.`,
      retryable: false,
    });
  }

  let set: TokenSet;
  try {
    markSpent(state.profile, refreshToken);
    set = await callRefresh(state, fromDisk, refreshToken);
  } catch (error) {
    if (!isInvalidGrant(error)) throw error;

    // Step 4: a sibling may have won a race that predates our acquisition. Its
    // rotated token is the only thing that can still work, so re-read once and
    // retry exactly once — never a loop (CC-A6).
    const retryCreds = await readFromDisk(state);
    const retryToken = retryCreds.refreshToken;
    if (
      retryToken === undefined ||
      spentTokens.get(state.profile)?.has(retryToken) === true
    ) {
      throw authExpired(state.profile, error);
    }
    state.logger.warn(
      'the refresh token was rejected; retrying once with the token another process rotated',
      { profile: state.profile },
    );
    try {
      markSpent(state.profile, retryToken);
      set = await callRefresh(state, retryCreds, retryToken);
    } catch (retryError) {
      if (isInvalidGrant(retryError)) throw authExpired(state.profile, retryError);
      throw retryError;
    }
  }

  // Adopt, then persist, then return: the caller cannot use the new access
  // token before the rotated refresh token has been written (CC-A1).
  adopted.set(state.profile, set);
  await persist(state, set);
  state.logger.info('refreshed the TikTok access token', {
    profile: state.profile,
    access_expires_at: set.accessExpiresAt,
    refresh_expires_at: set.refreshExpiresAt,
  });
  return set.accessToken;
}

/**
 * `env_file_busy` fallback (TOOLS.md § 3.0 note): the lock never came free, so
 * re-read the file **once** — the holder may have finished writing between the
 * last wait slice and now — and adopt a usable token before surfacing the
 * error. Only a file that still has nothing usable makes the timeout real; a
 * forced refresh that finds nothing but the token it already holds surfaces the
 * (retryable) busy error rather than replaying a token TikTok just rejected.
 */
async function adoptAfterLockTimeout(
  state: RefreshState,
  busy: unknown,
): Promise<string> {
  let onDisk: TokenSet | undefined;
  try {
    onDisk = toCachedSet(await readFromDisk(state));
  } catch {
    onDisk = undefined;
  }
  if (onDisk !== undefined && isUsableFromDisk(state, onDisk, state.clock.now())) {
    adopted.set(state.profile, onDisk);
    state.logger.warn(
      'the credential file was locked, but it already held a token another process ' +
        'had refreshed; continuing with it',
      { profile: state.profile },
    );
    return onDisk.accessToken;
  }
  throw busy;
}

/** The lock knobs, mirrored from settings (CONFIGURATION.md § Env-file lock). */
function lockOptions(state: RefreshState): Parameters<typeof withEnvLock>[2] {
  return {
    waitMs: state.settings.envLockWaitMs,
    staleMs: state.settings.envLockStaleMs,
    heartbeatMs: state.settings.envLockHeartbeatMs,
    clock: state.clock,
    logger: state.logger,
  };
}

/**
 * Line the adopted set up with a fresh read of the file before it is served.
 *
 * The file is the source of truth (AUTH.md § 6): a `login --force` run by
 * another process may have bound it to a different account, and a
 * `login --revoke` may have cleared it. Serving the adopted token past either
 * would post as the account the user just replaced, or as one they logged out
 * of. So the file's set is adopted wholesale whenever it holds one, and a file
 * with no complete set drops the cache — the locked section then refreshes
 * from what is left, or reports the login gone.
 *
 * The one exception is a file still holding a refresh token this process has
 * already spent: that is our own pre-rotation copy (a persist that failed, or a
 * value pinned in the process environment, CC-H3/CC-F2), and the adopted set is
 * the newer one.
 */
function reconcileWithDisk(
  state: RefreshState,
  fromDisk: ProfileCredentials,
): TokenSet | undefined {
  const cached = adopted.get(state.profile);
  const diskRefresh = fromDisk.refreshToken;
  if (
    diskRefresh !== undefined &&
    spentTokens.get(state.profile)?.has(diskRefresh) === true
  ) {
    return cached;
  }
  const onDisk = toCachedSet(fromDisk);
  if (onDisk === undefined) {
    adopted.delete(state.profile);
    return undefined;
  }
  if (cached !== undefined && cached.accessToken !== onDisk.accessToken) {
    state.logger.debug('adopted a token another process had already refreshed', {
      profile: state.profile,
    });
  }
  adopted.set(state.profile, onDisk);
  return onDisk;
}

/**
 * The whole refresh attempt, from the re-read to the locked section.
 *
 * It lives behind the single-flight map, so the re-read happens once per burst
 * of callers rather than once per caller. A forced refresh with a token already
 * adopted skips it: the caller holds a token TikTok just rejected, and the
 * locked section's own re-read decides whether a sibling's rotation can stand
 * in for the refresh (`isUsableFromDisk`), which needs the rejected token still
 * adopted to compare against.
 */
async function runRefresh(state: RefreshState): Promise<string> {
  if (state.deps.force !== true || !adopted.has(state.profile)) {
    const current = reconcileWithDisk(state, await readFromDisk(state));
    if (
      current !== undefined &&
      state.deps.force !== true &&
      isFresh(current, state.clock.now(), state.settings.tokenRefreshSkewS)
    ) {
      return current.accessToken;
    }
  }
  try {
    return await withEnvLock(
      state.envFilePath,
      () => refreshUnderLock(state),
      lockOptions(state),
    );
  } catch (error) {
    if (isTikTokError(error) && error.code === 'env_file_busy') {
      return await adoptAfterLockTimeout(state, error);
    }
    throw error;
  }
}

/**
 * A valid access token for `profile`, refreshing it when it is inside the
 * `TT_TOKEN_REFRESH_SKEW_S` window (default 30 min) of its expiry.
 *
 * Concurrent callers for the same profile coalesce onto one refresh; callers
 * for *different* profiles do not block each other in process, but they do
 * serialize on the env-file lock, because they share one file.
 *
 * @throws TikTokError `auth_expired` (terminal, not retryable) when the
 *   refresh token is gone or TikTok rejects it with `invalid_grant`;
 *   `env_file_busy` (retryable) when another process held the credential file
 *   for the whole wait and left nothing usable behind.
 */
export async function ensureFreshAccessToken(
  profile: string,
  deps: RefreshDeps = {},
): Promise<string> {
  const name = normalizeProfileName(profile);
  const env = deps.env ?? process.env;
  const settings = deps.settings ?? loadSettings(env);
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger({ level: settings.logLevel, clock });

  // Everything up to `inFlight.set` stays synchronous: an `await` before the
  // map is written would let two concurrent callers both miss it and refresh
  // twice, which is exactly the rotation race single-flight exists to prevent.
  // Even a fresh adopted token goes through the attempt: it is only served once
  // the file has been re-read and still agrees (`reconcileWithDisk`).
  const pending = inFlight.get(name);
  if (pending !== undefined) return await pending;

  const state: RefreshState = {
    profile: name,
    envFilePath: resolveEnvFilePath(env),
    settings,
    clock,
    logger,
    env,
    deps,
  };
  const attempt: Promise<string> = runRefresh(state).finally(() => {
    // `resetTokenCache` may have dropped this entry and a newer refresh taken
    // the slot; clearing that one would let a third caller rotate in parallel.
    if (inFlight.get(name) === attempt) inFlight.delete(name);
  });
  inFlight.set(name, attempt);
  return await attempt;
}

// ---------------------------------------------------------------------------
// revocation (AUTH.md § 4)
// ---------------------------------------------------------------------------

/** The token fields a revoke clears; writing an empty value reads as absent. */
const CLEARED: Partial<ProfileCredentials> = Object.freeze({
  accessToken: '',
  accessExpiresAt: '',
  refreshToken: '',
  refreshExpiresAt: '',
  openId: '',
  scopes: [],
});

/**
 * Revoke `profile`'s access token upstream and clear its keys locally.
 *
 * **The publish journal is untouched.** It is the only audit trail for "did it
 * post?", and destroying it on revoke would destroy exactly the record needed
 * most (SYNTHESIS § 2.10); purging is the separate, explicit `--purge-journal`
 * flag.
 *
 * An upstream failure does not stop the local clear: a token this machine can
 * no longer use is worse kept than dropped, and the user's next step is a fresh
 * `login` either way. The failure is logged.
 *
 * A local clear that fails is *returned*, not just logged: the CLI would
 * otherwise report "tokens cleared" over a file that still holds them, which is
 * the one lie a logout must never tell. The outcome is a value rather than a
 * throw so the caller can still say what happened upstream — the token may be
 * dead at TikTok even though its copy is still on disk.
 */
export async function revokeToken(
  profile: string,
  deps: RevokeDeps = {},
): Promise<RevokeOutcome> {
  const name = normalizeProfileName(profile);
  const env = deps.env ?? process.env;
  const settings = deps.settings ?? loadSettings(env);
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger({ level: settings.logLevel, clock });
  const envFilePath = resolveEnvFilePath(env);

  const creds = readProfile(name, await readEnvFile(envFilePath), env);
  const accessToken = creds.accessToken ?? adopted.get(name)?.accessToken;

  const revokeUpstream = async (
    token: string,
    clientKey: string,
    clientSecret: string,
  ): Promise<RevokeOutcome['upstream']> => {
    registerSecret(token);
    try {
      await oauthRequest<unknown>(
        requestOptions(
          { ...deps, settings },
          originFor(settings, API_ORIGIN),
          REVOKE_PATH,
          {
            client_key: clientKey,
            client_secret: clientSecret,
            token,
          },
        ),
      );
      return 'revoked';
    } catch (error) {
      logger.warn(
        'TikTok did not confirm the revocation; clearing the local credentials anyway',
        {
          profile: name,
          reason: error instanceof Error ? error.message : 'unknown',
        },
      );
      return 'unconfirmed';
    }
  };

  let upstream: RevokeOutcome['upstream'] = 'none';
  if (accessToken !== undefined) {
    upstream = await revokeUpstream(accessToken, creds.clientKey, creds.clientSecret);
  }

  adopted.delete(name);
  // The spent-token memo is only meaningful next to an adopted set; leaving it
  // behind would make a later login's first refresh look like a replay.
  spentTokens.delete(name);
  const cleared = await withEnvLock(
    envFilePath,
    async () => {
      // A refresh elsewhere (a running server) may have rotated the token
      // between the read above and this lock. Revoke what is on the file now
      // too, or the rotated token outlives the logout upstream.
      const current = readProfile(name, await readEnvFile(envFilePath), env);
      if (current.accessToken !== undefined && current.accessToken !== accessToken) {
        upstream = await revokeUpstream(
          current.accessToken,
          current.clientKey,
          current.clientSecret,
        );
      }
      const { persisted } = await persistProfilePatch(envFilePath, name, CLEARED, {
        clock,
        logger,
        ...(deps.rename === undefined ? {} : { rename: deps.rename }),
      });
      if (!persisted) {
        logger.warn(
          'the credentials could not be cleared from the env file; remove them by hand',
          { profile: name, path: envFilePath, key: envKeyFor(name, 'accessToken') },
        );
      }
      return persisted;
    },
    {
      waitMs: settings.envLockWaitMs,
      staleMs: settings.envLockStaleMs,
      heartbeatMs: settings.envLockHeartbeatMs,
      clock,
      logger,
    },
  );
  return { profile: name, envFilePath, upstream, cleared };
}

/**
 * What `forgetRevokedProfile` did. `cleared`: the tokens were on disk and are
 * gone. `absent`: there was nothing to clear. `other-account`: the profile now
 * holds another TikTok account's login, which the revocation does not concern.
 * `unwritable`: the env file could not be rewritten, so the keys are still on
 * disk.
 */
export type ForgetOutcome = 'cleared' | 'absent' | 'other-account' | 'unwritable';

/**
 * Clear `profile`'s tokens locally because TikTok reported that the user
 * removed this app's access (`authorization.removed`, TIKTOK-API.md § 10).
 *
 * Unlike {@link revokeToken} nothing is sent upstream: the grant is already
 * gone at TikTok, and the token would only be refused. The clear happens only
 * while the profile still holds the login of `openId`, the account the event
 * names; a profile re-logged into another account in the meantime keeps it.
 * The publish journal is untouched, as on every revoke.
 */
export async function forgetRevokedProfile(
  profile: string,
  openId: string,
  deps: RevokeDeps = {},
): Promise<ForgetOutcome> {
  const name = normalizeProfileName(profile);
  const env = deps.env ?? process.env;
  const settings = deps.settings ?? loadSettings(env);
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger({ level: settings.logLevel, clock });
  const envFilePath = resolveEnvFilePath(env);

  return await withEnvLock(
    envFilePath,
    async (): Promise<ForgetOutcome> => {
      const current = readProfile(name, await readEnvFile(envFilePath), env);
      if (current.openId !== undefined && current.openId !== openId) {
        return 'other-account';
      }
      // Dropped even when the file holds nothing: an adopted set would keep
      // serving the dead token until it expired.
      adopted.delete(name);
      spentTokens.delete(name);
      if (current.accessToken === undefined && current.refreshToken === undefined) {
        return 'absent';
      }
      const { persisted } = await persistProfilePatch(envFilePath, name, CLEARED, {
        clock,
        logger,
        ...(deps.rename === undefined ? {} : { rename: deps.rename }),
      });
      return persisted ? 'cleared' : 'unwritable';
    },
    {
      waitMs: settings.envLockWaitMs,
      staleMs: settings.envLockStaleMs,
      heartbeatMs: settings.envLockHeartbeatMs,
      clock,
      logger,
    },
  );
}
