import { maskOpenId } from '../../../api/context.js';
import { getUserInfo } from '../../../api/user.js';
import { listProfiles } from '../../../core/config.js';
import { isTikTokError } from '../../../core/errors.js';
import { resolveEnabledPackages } from '../../../core/settings.js';
import { allTools } from '../../../tools/index.js';
import {
  type Finding,
  ok,
  info,
  warn,
  fail,
  findingFromError,
  hasCode,
  type Check,
  REFRESH_WARN_MS,
  unit,
  relative,
  profileReadFailure,
  loginCommand,
} from '../shared.js';

export const credentialsCheck: Check = {
  id: 'app-credentials',
  title: 'app credentials',
  run: async (ctx) => {
    if (hasCode(ctx.credentialsError, 'missing_credentials')) {
      return [findingFromError(ctx.credentialsError)];
    }
    // Any other read failure belongs to the profiles or tokens row.
    if (ctx.credentials === undefined) return [];
    return await Promise.resolve([ok('TT_CLIENT_KEY and TT_CLIENT_SECRET are set')]);
  },
};

export const profilesCheck: Check = {
  id: 'profiles',
  title: 'profiles',
  run: async (ctx) => {
    // CC-F4: TT_ACTIVE_PROFILE pointing at a profile that does not exist is a
    // hard error, and its message already lists the ones that do.
    if (hasCode(ctx.credentialsError, 'unknown_profile')) {
      return [findingFromError(ctx.credentialsError)];
    }
    const names = listProfiles(ctx.snapshot, ctx.env);
    const rows = names.map((name) => (name === ctx.profile ? `${name} (active)` : name));
    return await Promise.resolve([ok(rows.join(', '))]);
  },
};

/** `readProfile` failures another row already reports; see the tokens row. */
const REPORTED_ELSEWHERE: readonly string[] = [
  'missing_credentials',
  'unknown_profile',
  'invalid_profile_name',
];

export const tokensCheck: Check = {
  id: 'tokens',
  title: 'tokens',
  run: async (ctx) => {
    if (ctx.credentials === undefined) {
      // The credentials / profiles rows already carry these reasons — the last
      // one because the profiles row's own `listProfiles` throws it again and
      // the runner turns that throw into its row.
      if (REPORTED_ELSEWHERE.some((code) => hasCode(ctx.credentialsError, code))) {
        return [];
      }
      // Every other read failure — a damaged expiry (`invalid_timestamp`,
      // CC-H2), or anything that is not a `TikTokError` at all — has no other
      // row to land in. Returning nothing here would print a clean report and
      // exit 0 over a profile the server cannot even load, so it fails here.
      return [profileReadFailure(ctx, ctx.credentialsError)];
    }
    const credentials = ctx.credentials;
    if (credentials.refreshToken === undefined) {
      return [
        fail(
          `profile ${ctx.profile} has no stored token — it has never completed a login`,
          loginCommand(ctx.profile),
        ),
      ];
    }

    const findings: Finding[] = [];
    if (credentials.openId !== undefined) {
      findings.push(ok(`open_id ${maskOpenId(credentials.openId)}`));
    }

    const nowMs = ctx.clock.now();
    const refreshExpiresAt = credentials.refreshExpiresAt;
    if (refreshExpiresAt === undefined) {
      findings.push(
        warn(
          'no refresh-token expiry on record, so its remaining life is unknown',
          `Re-run ${loginCommand(ctx.profile)} to store one.`,
        ),
      );
    } else {
      // CC-A5: an expired refresh token is terminal and names the login command
      // — never a retry loop. Inside 30 days it is a warning, because a server
      // that stops working next month should say so this month.
      const delta = Date.parse(refreshExpiresAt) - nowMs;
      if (Number.isNaN(delta)) {
        findings.push(
          fail(
            `the stored refresh expiry ${refreshExpiresAt} is not a valid timestamp`,
            loginCommand(ctx.profile),
          ),
        );
      } else if (delta <= 0) {
        findings.push(
          fail(
            `the refresh token expired ${relative(delta)} (${refreshExpiresAt}); this server ` +
              'cannot renew it on its own',
            loginCommand(ctx.profile),
          ),
        );
      } else if (delta <= REFRESH_WARN_MS) {
        findings.push(
          warn(
            `the refresh token expires ${relative(delta)} (${refreshExpiresAt})`,
            `Re-run ${loginCommand(ctx.profile)} before then.`,
          ),
        );
      } else {
        findings.push(ok(`refresh token valid until ${refreshExpiresAt}`));
      }
    }

    const accessExpiresAt = credentials.accessExpiresAt;
    if (accessExpiresAt !== undefined) {
      const delta = Date.parse(accessExpiresAt) - nowMs;
      findings.push(
        Number.isNaN(delta) || delta > 0
          ? ok(`access token valid until ${accessExpiresAt}`)
          : // Not a problem: renewing it is exactly what the refresh flow does.
            info(
              `the access token expired ${relative(delta)}; it is renewed automatically on the next call`,
            ),
      );
    }
    return await Promise.resolve(findings);
  },
};

/**
 * Granted scopes vs. the tools the enabled packages actually register.
 *
 * Reported per *tool* rather than per package on purpose. The package → scope
 * table already exists twice (the login CLI asks for a wider set than the tools
 * require), so a third copy here would be a third thing to keep equal; and
 * reading the live manifest keeps the answer honest while packages are still
 * filling in — a package with no tools yet is reported as exactly that, never
 * as "ok".
 */
export const scopesCheck: Check = {
  id: 'scopes',
  title: 'scopes',
  run: async (ctx) => {
    if (ctx.settings === undefined || ctx.credentials === undefined) return [];
    const granted = ctx.credentials.scopes ?? [];
    const enabled = new Set(resolveEnabledPackages(ctx.settings));
    const findings: Finding[] = [
      granted.length === 0
        ? warn(
            `profile ${ctx.profile} has no granted scopes on record`,
            loginCommand(ctx.profile),
          )
        : ok(`granted: ${granted.join(', ')}`),
    ];

    const tools = allTools(ctx.packages).filter((spec) => enabled.has(spec.package));
    const blocked = tools.filter((spec) =>
      spec.scopes.some((scope) => !granted.includes(scope)),
    );
    if (blocked.length > 0) {
      const missing = [
        ...new Set(
          blocked.flatMap((spec) => spec.scopes.filter((s) => !granted.includes(s))),
        ),
      ];
      findings.push(
        warn(
          `${unit(blocked.length, 'tool stays', 'tools stay')} unavailable for want of ` +
            `${missing.join(', ')}: ${blocked.map((spec) => spec.name).join(', ')}`,
          `${loginCommand(ctx.profile)} --scopes ${[...granted, ...missing].join(',')}`,
        ),
      );
    } else if (tools.length > 0) {
      findings.push(
        ok(
          `all ${unit(tools.length, 'tool', 'tools')} of the enabled packages are usable`,
        ),
      );
    }

    // An enabled package that ships no tools in this build is a roadmap hole,
    // not a configuration mistake — but silence would read as "it works". The
    // row is here for the next package that is declared before it is written
    // (ROADMAP.md:68, "Optional: Research API package (`research`)"); today's
    // manifest gives all five at least one tool, which is why the manifest is a
    // seam ({@link DoctorContext.packages}) rather than an excluded branch.
    const empty = [...enabled].filter(
      (pkg) => !tools.some((spec) => spec.package === pkg),
    );
    if (empty.length > 0) {
      findings.push(
        info(`enabled but not implemented in this build: ${empty.join(', ')}`),
      );
    }
    return await Promise.resolve(findings);
  },
};

/**
 * The one online check: a single `user/info` call with the cheapest field set.
 *
 * An auth-class rejection is the answer the user came for and fails the run.
 * A transport failure or a temporary upstream error is a warning instead — a
 * flaky network is not a broken installation, and failing CI over it would be.
 */
export const probeCheck: Check = {
  id: 'api-probe',
  title: 'api probe',
  run: async (ctx) => {
    if (ctx.offline) return [info('skipped (--offline)')];
    if (ctx.createContext === undefined || ctx.credentials === undefined) {
      return [info('skipped — the local configuration has to be fixed first')];
    }
    const granted = ctx.credentials.scopes ?? [];
    if (!granted.includes('user.info.basic')) {
      return [
        info(
          `skipped — profile ${ctx.profile} has not granted user.info.basic, so there is no ` +
            'read to probe with',
        ),
      ];
    }

    try {
      const api = await ctx.createContext(ctx.profile);
      const user = await getUserInfo(api, ['open_id', 'display_name']);
      const whose =
        user.display_name === undefined
          ? 'the stored token'
          : `${user.display_name}'s token`;
      return [ok(`TikTok accepted ${whose}`)];
    } catch (err) {
      if (isTikTokError(err) && err.kind === 'network') {
        return [
          warn(
            `could not reach TikTok: ${err.message}`,
            'This is a connectivity problem, not a credential one — try again.',
          ),
        ];
      }
      if (isTikTokError(err) && err.retryable) {
        return [
          warn(
            `TikTok answered with a temporary error: ${err.message}`,
            'Try again later.',
          ),
        ];
      }
      if (isTikTokError(err) && err.kind === 'auth') {
        return [fail(err.message, loginCommand(ctx.profile))];
      }
      return [findingFromError(err)];
    }
  },
};
