import type { LookupFn } from '../../runtime.js';
import type { ServerRuntime } from '../../mcp/server.js';
import type { Clock } from '../../core/clock.js';
import type { EnvFileSnapshot, ProfileCredentials } from '../../core/config.js';
import { isTikTokError } from '../../core/errors.js';
import type { Logger } from '../../core/log.js';
import type { Settings } from '../../core/settings.js';
import type { ToolPackageSpec } from '../../tools/index.js';
import { CLI_NAME, type CliDeps, type CliIo } from '../index.js';

// ---------------------------------------------------------------------------
// findings
// ---------------------------------------------------------------------------

/**
 * How much a finding matters. Only `fail` changes the exit code: `warn` is for
 * something that works now and will stop working, `info` for a fact worth
 * stating, `ok` for a check that passed.
 */
export type Severity = 'ok' | 'info' | 'warn' | 'fail';

export interface Finding {
  readonly severity: Severity;
  /** One line of prose; the renderer prefixes it with the check's title. */
  readonly text: string;
  /** The command or edit that resolves it, printed under the row. */
  readonly remediation?: string;
}

function finding(severity: Severity, text: string, remediation?: string): Finding {
  return remediation === undefined ? { severity, text } : { severity, text, remediation };
}

export const ok = (text: string, remediation?: string): Finding =>
  finding('ok', text, remediation);
export const info = (text: string, remediation?: string): Finding =>
  finding('info', text, remediation);
export const warn = (text: string, remediation?: string): Finding =>
  finding('warn', text, remediation);
export const fail = (text: string, remediation?: string): Finding =>
  finding('fail', text, remediation);

/** A thrown `TikTokError` already carries its own remediation; anything else does not. */
export function findingFromError(err: unknown): Finding {
  if (isTikTokError(err)) {
    return err.remediation === undefined
      ? fail(err.message)
      : fail(err.message, err.remediation);
  }
  return fail(err instanceof Error ? err.message : String(err));
}

export function hasCode(err: unknown, code: string): boolean {
  return isTikTokError(err) && err.code === code;
}

// ---------------------------------------------------------------------------
// the check contract
// ---------------------------------------------------------------------------

/**
 * `doctor`'s process seams: the shared {@link CliDeps} plus the resolver the
 * resolve-and-pin switch hands out when it is on (`node:dns`'s `lookup` by
 * default). A test injects a fixed answer so no real resolver is consulted.
 */
export interface DoctorDeps extends CliDeps {
  lookup?: LookupFn;
}

/** Everything the checks read, resolved once before the first one runs. */
export interface DoctorContext {
  readonly deps: DoctorDeps;
  readonly io: CliIo;
  readonly platform: NodeJS.Platform;
  /**
   * Where this build is loaded from. A seam for the same reason
   * {@link platform} is one: the install check must be assertable on both
   * platforms from one test run, and `import.meta.url` is not overridable.
   */
  readonly modulePath: string;
  /**
   * The tool manifest the scope matrix is read from; defaults to the live one
   * (`allTools()`). A seam for the same reason {@link modulePath} is one: the
   * "enabled but not implemented" row is about a package that ships no tools,
   * which today's manifest cannot produce and a future one can, so the only way
   * to hold the row honest is to hand the check a manifest that has such a gap.
   */
  readonly packages?: readonly ToolPackageSpec[];
  readonly clock: Clock;
  readonly logger: Logger;
  /** The resolved env-file path — the read source and the write target. */
  readonly envFilePath: string;
  readonly snapshot: EnvFileSnapshot;
  /** Env file first, process environment on top (CC-F2) — what everything reads. */
  readonly env: NodeJS.ProcessEnv;
  /** `undefined` when `loadSettings` rejected the environment (CC-F6). */
  readonly settings?: Settings;
  readonly settingsError?: unknown;
  readonly proxyDisablesPin?: boolean;
  /** The profile every per-profile check reports on. */
  readonly profile: string;
  /** {@link profile}'s record, or the reason it could not be read. */
  readonly credentials?: ProfileCredentials;
  readonly credentialsError?: unknown;
  /** `--offline`: no check may touch the network. */
  readonly offline: boolean;
  /** Available only when configuration validation succeeded. */
  readonly createContext?: ServerRuntime['createContext'];
}

/**
 * One health check. `id` is stable — it is what a bug report quotes — and
 * `title` prefixes every row the check produces.
 */
export interface Check {
  readonly id: string;
  readonly title: string;
  run(ctx: DoctorContext): Promise<readonly Finding[]>;
}

// ---------------------------------------------------------------------------
// formatting helpers
// ---------------------------------------------------------------------------

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** CC-A5: the horizon at which a still-valid refresh token becomes a warning. */
export const REFRESH_WARN_MS = 30 * DAY;

export function unit(count: number, one: string, many: string): string {
  return `${String(count)} ${count === 1 ? one : many}`;
}

export function humanDuration(ms: number): string {
  const abs = Math.abs(ms);
  if (abs >= DAY) return unit(Math.round(abs / DAY), 'day', 'days');
  if (abs >= HOUR) return unit(Math.round(abs / HOUR), 'hour', 'hours');
  if (abs >= MINUTE) return unit(Math.round(abs / MINUTE), 'minute', 'minutes');
  return unit(Math.round(abs / SECOND), 'second', 'seconds');
}

/** `in 12 days` / `3 hours ago`, from a signed delta against now. */
export function relative(deltaMs: number): string {
  return deltaMs >= 0 ? `in ${humanDuration(deltaMs)}` : `${humanDuration(deltaMs)} ago`;
}

/** A POSIX mode as the four octal digits `chmod` speaks. */
export function octal(mode: number): string {
  return `0${(mode & 0o777).toString(8).padStart(3, '0')}`;
}

/** Paths are quoted so a copy-pasted remediation survives a space in the path. */
export function quote(path: string): string {
  return JSON.stringify(path);
}

/**
 * An error as one block of prose: the message, then its remediation on its own
 * line.
 *
 * The prose form of what {@link findingFromError} already decides, so the two
 * renderings of one failure cannot disagree: `--json` reports an unreadable
 * configuration as a `fail` finding, and this is that same finding written out
 * for a human. Classifying in one place also means the shapes only the `unknown`
 * in the signature admits — a `TikTokError` carrying no remediation, a thrown
 * non-`Error` — are handled where the tests that break a check already drive
 * them, instead of a second copy here that no caller can reach.
 */
export function describeError(error: unknown): string {
  const { text, remediation } = findingFromError(error);
  return remediation === undefined ? text : `${text}\n${remediation}`;
}

/**
 * A profile `readProfile` refused, as the tokens row's `fail`. The error code is
 * kept in the text because it is the stable half of the message — what a bug
 * report or a `--json` consumer can match on. A throw that carries no
 * remediation of its own still gets one, since a `fail` row with nothing to do
 * about it is a dead end.
 */
export function profileReadFailure(ctx: DoctorContext, err: unknown): Finding {
  const base = findingFromError(err);
  const code = isTikTokError(err) ? ` (${err.code})` : '';
  return fail(
    `profile ${ctx.profile} could not be read${code}: ${base.text}`,
    base.remediation ??
      `Check ${quote(ctx.envFilePath)} for a damaged value, then re-run ${loginCommand(ctx.profile)}.`,
  );
}

/** The command every remediation tells the user to run for `profile`. */
export function loginCommand(profile: string): string {
  return `npx ${CLI_NAME} login --profile ${profile}`;
}
