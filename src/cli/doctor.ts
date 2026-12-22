/**
 * `tiktok-mcp-ai doctor` — the offline + online health check (README § "Verify
 * your setup", ARCHITECTURE.md § 2, TASK-BREAKDOWN TC-3).
 *
 * This module owns **the check-list**: {@link DOCTOR_CHECKS} is the ordered set
 * of health checks, and a later task that wants to add one registers a
 * {@link Check} here instead of rewriting the runner. Every check answers with
 * {@link Finding}s rather than printing, so the rendering, the tally and the
 * exit code are decided in exactly one place.
 *
 * Design notes:
 *
 * - **Only a `fail` is fatal.** README documents `doctor` as a CI/readiness
 *   gate, and a gate that trips on "TT_MEDIA_ROOT is not set" is a gate nobody
 *   keeps. Warnings are for what works today and will not tomorrow.
 * - **One check never aborts the rest.** A check that throws becomes a `fail`
 *   row of its own and the remaining checks still run — the whole value of this
 *   command is the *complete* picture, especially when something is broken.
 * - **Findings print as each check finishes**, so the report is readable while
 *   it is still being produced. The CC-F3 "fix it now?" prompt is therefore
 *   asked with the env-file row above it and its own permissions row not yet
 *   printed — which is why the question restates the mode it is about instead of
 *   pointing at a row that only exists once the answer is in.
 * - **`--json` prints one document and nothing else** — the rows, the header and
 *   the summary are only the human rendering of the same report, so a consumer
 *   parses stdout whole instead of scraping lines.
 * - **Nothing secret is printed.** Only a masked `open_id`, scope names,
 *   expiries and paths ever reach a row — and `cliIo` redacts on top of that.
 * - **The scope matrix is derived from the live manifest** (`allTools()` and the
 *   `scopes` each spec declares) instead of from a third copy of the package →
 *   scope table: doctor reports which *registered tools* the profile cannot run,
 *   which stays honest while packages are still filling in.
 */

import { buildServerRuntime } from '../runtime.js';
import { fileURLToPath } from 'node:url';
import {
  normalizeProfileName,
  readProfile,
  type ProfileCredentials,
} from '../core/config.js';
import { DEFAULT_PROFILE } from '../core/settings.js';
import {
  cliIo,
  CLI_NAME,
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_USAGE,
  type CliIo,
} from './index.js';
import {
  type Finding,
  findingFromError,
  type DoctorDeps,
  type DoctorContext,
  type Check,
  describeError,
} from './doctor/shared.js';
import {
  envFileCheck,
  permissionsCheck,
  schemaCheck,
  settingsCheck,
  envLockCheck,
} from './doctor/checks/configuration.js';
import {
  credentialsCheck,
  profilesCheck,
  tokensCheck,
  scopesCheck,
  probeCheck,
} from './doctor/checks/identity.js';
import {
  mediaRootCheck,
  journalCheck,
  localDataCheck,
  transportCheck,
  installCheck,
} from './doctor/checks/runtime.js';
import {
  renderFinding,
  type Tally,
  renderSummary,
  type DoctorReportCheck,
  exitCodeFor,
  doctorReport,
  renderJsonReport,
} from './doctor/render.js';

export type {
  Severity,
  Finding,
  DoctorDeps,
  DoctorContext,
  Check,
} from './doctor/shared.js';
export {
  renderFinding,
  renderSummary,
  renderJsonReport,
  type Tally,
  type DoctorReportCheck,
  type DoctorReport,
} from './doctor/render.js';

/**
 * The ordered check-list. Infrastructure first (where configuration comes from,
 * whether it is readable, whether it is valid), then identity, then the one
 * online call, then the runtime surface — so the first `fail` a reader hits is
 * the one that explains the rows below it.
 */
export const DOCTOR_CHECKS: readonly Check[] = Object.freeze([
  envFileCheck,
  permissionsCheck,
  schemaCheck,
  settingsCheck,
  envLockCheck,
  credentialsCheck,
  profilesCheck,
  tokensCheck,
  scopesCheck,
  probeCheck,
  mediaRootCheck,
  journalCheck,
  localDataCheck,
  transportCheck,
  installCheck,
]);

// ---------------------------------------------------------------------------
// flags
// ---------------------------------------------------------------------------

interface DoctorFlags {
  profile?: string;
  offline: boolean;
  /** Print one {@link DoctorReport} instead of rows — and nothing else. */
  json: boolean;
  help: boolean;
}

type ParseResult =
  | { readonly ok: true; readonly flags: DoctorFlags }
  | { readonly ok: false; readonly message: string };

export function doctorUsage(): string {
  return [
    `Usage: ${CLI_NAME} doctor [options]`,
    '',
    'Options:',
    '  --profile <name>   profile to check (default: TT_LOCK_PROFILE, else',
    '                     TT_ACTIVE_PROFILE, else DEFAULT)',
    '  --offline          skip the live TikTok probe and run the local checks only',
    '  --json             print the report as one JSON document, nothing else',
    '  -h, --help         show this help',
    '',
    'Exit codes: 0 = healthy (warnings allowed), 1 = a check failed, 2 = usage error.',
    '',
  ].join('\n');
}

/** Same grammar as `login`: `--flag value` and `--flag=value`; unknown is an error. */
export function parseDoctorArgs(argv: readonly string[]): ParseResult {
  const flags: DoctorFlags = { offline: false, json: false, help: false };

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

    let value: string | undefined;
    if (name === '--profile') {
      if (inline !== undefined) value = inline;
      else {
        consumed = i + 1;
        value = argv[consumed];
      }
      // `--profile --json` is a missing value, not a profile named "--json".
      const flagLike = inline === undefined && value?.startsWith('-') === true;
      if (value === undefined || value === '' || flagLike) {
        return { ok: false, message: `${name} needs a value.` };
      }
      try {
        value = normalizeProfileName(value);
      } catch (error) {
        // `normalizeProfileName` throws only a `configError`.
        return { ok: false, message: (error as Error).message };
      }
    } else if (inline !== undefined) {
      return { ok: false, message: `${name} does not take a value.` };
    }

    switch (name) {
      case '--profile':
        flags.profile = value;
        break;
      case '--offline':
        flags.offline = true;
        break;
      case '--json':
        flags.json = true;
        break;
      case '-h':
      case '--help':
        flags.help = true;
        break;
      default:
        return { ok: false, message: `Unknown option ${JSON.stringify(arg)}.` };
    }
  }
  return { ok: true, flags };
}

// ---------------------------------------------------------------------------
// the command
// ---------------------------------------------------------------------------

/**
 * The default for {@link DoctorContext.modulePath}.
 *
 * A module URL that is not a `file:` one (never true of a published install, but
 * possible under an experimental loader) yields an empty path rather than failing
 * the whole run over a diagnostic. The install check then finds no `_npx` segment
 * and reports "not running from the npx cache" — the same answer an ordinary
 * global install gets, which is the safe direction to be wrong about a hint.
 *
 * @param url The module URL to resolve. Defaults to this module's own, which is
 *   what production wants and what `import.meta.url` cannot be made to say
 *   otherwise; it is a parameter so the non-`file:` arm is reachable from a test
 *   through the real function instead of being excluded from coverage.
 */
export function resolveModulePath(url: string = import.meta.url): string {
  try {
    return fileURLToPath(url);
  } catch {
    return '';
  }
}

/**
 * Resolve everything the checks share.
 *
 * Only the env-file read may fail the whole command: without a snapshot there is
 * no configuration to check. A rejected *settings* environment and an unreadable
 * *profile* are carried into the context instead, because those are findings —
 * and reporting the other thirteen checks around them is the entire point.
 */
async function createContext(
  deps: DoctorDeps,
  io: CliIo,
  flags: DoctorFlags,
): Promise<DoctorContext> {
  const platform = deps.platform ?? process.platform;
  const processEnv = deps.env ?? process.env;
  const startup = await buildServerRuntime(processEnv, {
    platform,
    clock: deps.clock,
    logger: deps.logger,
    lookup: deps.lookup,
    diagnostic: true,
  });
  const { envFilePath, snapshot, env, clock, settings, log: logger } = startup;
  const profile = normalizeProfileName(
    flags.profile ?? settings?.lockProfile ?? settings?.activeProfile ?? DEFAULT_PROFILE,
  );

  let credentials: ProfileCredentials | undefined;
  let credentialsError: unknown;
  try {
    credentials = readProfile(profile, snapshot, env);
  } catch (err) {
    credentialsError = err;
  }

  return {
    deps,
    io,
    platform,
    modulePath: deps.modulePath ?? resolveModulePath(),
    clock,
    logger,
    envFilePath,
    snapshot,
    env,
    ...(settings === undefined ? {} : { settings }),
    ...('settingsError' in startup
      ? { settingsError: startup.settingsError }
      : {
          proxyDisablesPin: startup.settings.dnsPin && startup.lookup === undefined,
          createContext: (name: string) => startup.runtime.createContext(name),
        }),
    profile,
    ...(credentials === undefined ? {} : { credentials }),
    ...(credentialsError === undefined ? {} : { credentialsError }),
    offline: flags.offline,
  };
}

/**
 * Run `doctor`.
 *
 * @returns The exit code the process should adopt: 0 when nothing failed
 *   (warnings are allowed — README documents this as a readiness gate), 2 for a
 *   usage error, 1 when a check failed or the configuration was unreadable. The
 *   code does not depend on `--json`: the flag changes the rendering, not the
 *   verdict.
 */
export async function runDoctor(deps: DoctorDeps = {}): Promise<number> {
  const io = cliIo(deps);
  const parsed = parseDoctorArgs(deps.argv ?? []);
  if (!parsed.ok) {
    io.err(`${parsed.message}\n\n${doctorUsage()}`);
    return EXIT_USAGE;
  }
  const flags = parsed.flags;
  if (flags.help) {
    io.out(doctorUsage());
    return EXIT_OK;
  }

  let ctx: DoctorContext;
  try {
    // `--json` is a machine mode, and the CC-F3 "fix it now?" prompt would block
    // a consumer that has no way to answer it — so it is closed off exactly the
    // way a non-terminal run closes it, at the seam the check reads.
    const ctxIo: CliIo = flags.json ? { ...io, isTTY: false } : io;
    ctx = await createContext(deps, ctxIo, flags);
  } catch (err) {
    // A run that produced no report says so: on stderr for a human, and as a
    // document of the ordinary shape for `--json` — one report, one channel,
    // never both.
    if (flags.json) {
      io.out(
        renderJsonReport(
          // `profile` is null because resolving it is one of the steps that just
          // failed (an invalid `TT_ACTIVE_PROFILE` or `TT_LOCK_PROFILE`; `--profile` is
          // refused earlier, by `parseDoctorArgs`).
          doctorReport(
            null,
            flags.offline,
            [
              {
                id: 'configuration',
                title: 'configuration',
                findings: [findingFromError(err)],
              },
            ],
            { ok: 0, info: 0, warn: 0, fail: 1 },
          ),
        ),
      );
    } else {
      io.err(`${describeError(err)}\n`);
    }
    return EXIT_FAILURE;
  }

  if (!flags.json) io.out(`${CLI_NAME} doctor — profile ${ctx.profile}\n\n`);

  const tally: Tally = { ok: 0, info: 0, warn: 0, fail: 0 };
  const checks: DoctorReportCheck[] = [];
  for (const check of DOCTOR_CHECKS) {
    let findings: readonly Finding[];
    try {
      findings = await check.run(ctx);
    } catch (err) {
      // One broken check must not cost the whole report: it becomes a row like
      // any other finding, and the remaining checks still run.
      findings = [findingFromError(err)];
    }
    for (const found of findings) {
      tally[found.severity] += 1;
      if (!flags.json) io.out(renderFinding(check, found));
    }
    checks.push({ id: check.id, title: check.title, findings });
  }

  if (flags.json) {
    io.out(renderJsonReport(doctorReport(ctx.profile, ctx.offline, checks, tally)));
  } else {
    io.out(`\n${renderSummary(tally)}`);
  }
  return exitCodeFor(tally);
}
