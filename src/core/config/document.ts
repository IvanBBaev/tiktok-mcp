import { DEFAULT_PROFILE, knownSettingVars } from '../settings.js';
import { isAbsolute, relative, sep, resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { TikTokError } from '../errors.js';
import { open } from 'node:fs/promises';
import { registerSecret } from '../redact.js';

/** The directory name used under the platform's config root. */
const APP_DIR = 'tiktok-mcp-ai';

/** The env-file schema this build writes; an absent marker reads as `1`. */
export const CONFIG_SCHEMA_VERSION = 1;

/** Valid env-file key shape; also what an `.env` parser can round-trip. */
const KEY_LINE = /^(export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

/** CC-F4: profile names match `[A-Z0-9_]+` and are upper-cased on read. */
const PROFILE_NAME = /^[A-Z0-9_]+$/;

// ---------------------------------------------------------------------------
// credentials
// ---------------------------------------------------------------------------

export interface ProfileCredentials {
  clientKey: string;
  clientSecret: string;
  accessToken?: string;
  accessExpiresAt?: string; // ISO-8601 UTC (CC-H2)
  refreshToken?: string;
  refreshExpiresAt?: string;
  openId?: string;
  scopes?: string[];
}

/** The per-profile token sextet (CONFIGURATION.md § Profiles). */
export const TOKEN_KEY_SUFFIX = {
  accessToken: 'ACCESS_TOKEN',
  accessExpiresAt: 'TOKEN_EXPIRES_AT',
  refreshToken: 'REFRESH_TOKEN',
  refreshExpiresAt: 'REFRESH_EXPIRES_AT',
  openId: 'OPEN_ID',
  scopes: 'SCOPES',
} as const satisfies Record<string, string>;

export type TokenField = keyof typeof TOKEN_KEY_SUFFIX;

/** The app credentials are per *installation*, never per profile — one app, many accounts. */
export const APP_KEY_NAME = {
  clientKey: 'TT_CLIENT_KEY',
  clientSecret: 'TT_CLIENT_SECRET',
} as const satisfies Record<string, string>;

export type AppField = keyof typeof APP_KEY_NAME;

/** Matches a per-profile token key case-insensitively; the name is upper-cased (CC-F4). */
export const PROFILE_KEY = new RegExp(
  `^TT_PROFILE_([A-Za-z0-9_]+)_(${Object.values(TOKEN_KEY_SUFFIX).join('|')})$`,
  'i',
);

/** Any key this server reads from the environment; win32 matches it in any case. */
const TT_KEY = /^TT_/i;

/**
 * A successful `PROFILE_KEY.exec`. Group 1 is `[A-Za-z0-9_]+` — mandatory, not
 * optional and not inside an alternation — so a match always carries the profile
 * name, exactly as the standard library declares `0` present on every
 * `RegExpExecArray`. Declaring it is what keeps `noUncheckedIndexedAccess` from
 * widening the name to `string | undefined` and inventing a guard for it.
 */
interface ProfileKeyMatch extends RegExpExecArray {
  1: string;
}

/**
 * The same trick for {@link KEY_LINE}. Groups 2 and 3 — the key and the raw
 * value — are not optional: a match means the line assigned something, so the
 * guard `noUncheckedIndexedAccess` would otherwise demand for them is a branch
 * nothing can reach. Group 1 (`export `) *is* optional and stays widened to
 * `string | undefined`, which is exactly what the rewrite needs to know.
 */
interface KeyLineMatch extends RegExpExecArray {
  2: string;
  3: string;
}

/** The `TT_` key a field maps to for a given profile. */
export function envKeyFor(profile: string, field: TokenField | AppField): string {
  if (field === 'clientKey' || field === 'clientSecret') return APP_KEY_NAME[field];
  const suffix = TOKEN_KEY_SUFFIX[field];
  return profile === DEFAULT_PROFILE ? `TT_${suffix}` : `TT_PROFILE_${profile}_${suffix}`;
}

// ---------------------------------------------------------------------------
// snapshot
// ---------------------------------------------------------------------------

/**
 * One parsed line. `key` is set only for assignment lines; comments, blank lines
 * and the file's final unterminated line all round-trip through `text` + `eol`.
 */
export interface EnvLine {
  readonly text: string;
  /** `"\n"`, `"\r\n"`, or `""` for a last line without a terminator. */
  readonly eol: string;
  readonly key?: string;
  /** The `export ` prefix, preserved when the line is rewritten. */
  readonly prefix?: string;
}

/** What both arms of {@link EnvFileSnapshot} carry, file or no file. */
interface EnvFileSnapshotBase {
  /** The absolute path this snapshot was read from. */
  readonly path: string;
  /** Effective key → value, duplicates resolved last-wins (CC-F1). */
  readonly values: ReadonlyMap<string, string>;
  /** `TT_CONFIG_SCHEMA` as literally present, `undefined` when absent. */
  readonly declaredSchema?: number;
  /** The effective schema — `declaredSchema` or `1` (CONFIGURATION.md § Schema versioning). */
  readonly schema: number;
  /** Non-fatal findings: duplicate keys, unknown `TT_*` keys (CC-F1). */
  readonly warnings: readonly string[];
  /** The raw document, for a byte-exact rewrite. Consumed by `persistProfilePatch`. */
  readonly lines: readonly EnvLine[];
  /** The dominant line ending, used for lines appended to the file. */
  readonly eol: '\n' | '\r\n';
}

/**
 * The file was there and was read. `mode` came off the *same* handle as the
 * bytes, so it describes the file those bytes came from and is never absent.
 */
export interface ExistingEnvFile extends EnvFileSnapshotBase {
  readonly exists: true;
  /** `st_mode & 0o777`. Meaningful on POSIX only (CC-F3). */
  readonly mode: number;
}

/**
 * No file yet — legal, not an error: the process environment may carry
 * everything (CC-F1). There is no mode, so this arm does not declare one: a
 * caller that wants `mode` has to narrow on `exists` first, which is the only
 * question that decides whether a mode exists at all.
 */
export interface MissingEnvFile extends EnvFileSnapshotBase {
  readonly exists: false;
}

/**
 * An immutable view of the env file at one instant, discriminated on `exists`.
 *
 * A union rather than one shape with an optional `mode`: `readEnvFile` builds
 * exactly two literals and each of them either has a mode or cannot have one,
 * so the optional field only ever manufactured guards that nothing could reach
 * (TESTING.md § What to do with an uncovered branch — "type artifact").
 */
export type EnvFileSnapshot = ExistingEnvFile | MissingEnvFile;

// ---------------------------------------------------------------------------
// path resolution
// ---------------------------------------------------------------------------

/**
 * Format paths for tool results only. Keep real paths in file operations,
 * stored schedules and plan bindings. Compare components, not string prefixes.
 */
export function displayPath(value: string): string {
  if (!isAbsolute(value)) return value;
  const suffix = relative(homedir(), value);
  if (suffix === '') return '~';
  if (suffix === '..' || suffix.startsWith('..' + sep) || isAbsolute(suffix))
    return value;
  return '~/' + suffix.split(sep).join('/');
}

function expandTilde(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\'))
    return resolve(homedir(), value.slice(2));
  return value;
}

/**
 * Where the env file lives (CONFIGURATION.md § Location, SYNTHESIS § 2.1).
 *
 * `TT_ENV_FILE` (tilde-expanded, then resolved) →
 * `$XDG_CONFIG_HOME/tiktok-mcp-ai/.env` (falling back to `~/.config/...`) on
 * POSIX → `%LOCALAPPDATA%\tiktok-mcp-ai\.env` on win32.
 * `%APPDATA%` is deliberately **not** used: roaming profiles replicate to other
 * machines and tokens must not roam.
 *
 * @param platform Injected so the resolver is testable on every OS leg
 *   (TESTING.md § core/config — "platform injected").
 */
export function resolveEnvFilePath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env['TT_ENV_FILE']?.trim();
  if (override !== undefined && override !== '') return resolve(expandTilde(override));

  if (platform === 'win32') {
    const localAppData = env['LOCALAPPDATA']?.trim();
    const root =
      localAppData !== undefined && localAppData !== ''
        ? localAppData
        : join(homedir(), 'AppData', 'Local');
    return join(root, APP_DIR, '.env');
  }

  const xdg = env['XDG_CONFIG_HOME']?.trim();
  // The XDG spec says a relative $XDG_CONFIG_HOME must be ignored.
  const root = xdg !== undefined && isAbsolute(xdg) ? xdg : join(homedir(), '.config');
  return join(root, APP_DIR, '.env');
}

// ---------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------

/** Split while remembering each line's own terminator, so mixed endings survive. */
function splitLines(text: string): { text: string; eol: string }[] {
  const out: { text: string; eol: string }[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '\n') continue;
    const crlf = i > start && text[i - 1] === '\r';
    out.push({ text: text.slice(start, crlf ? i - 1 : i), eol: crlf ? '\r\n' : '\n' });
    start = i + 1;
  }
  if (start < text.length) out.push({ text: text.slice(start), eol: '' });
  return out;
}

/** Strip one layer of matching quotes. No escape processing — see the module docstring. */
function unquote(raw: string): string {
  const value = raw.trim();
  if (value.length < 2) return value;
  const first = value[0];
  if ((first === '"' || first === "'") && value.endsWith(first))
    return value.slice(1, -1);
  return value;
}

export function configError(opts: {
  code: string;
  message: string;
  remediation?: string;
  cause?: unknown;
}): TikTokError {
  return new TikTokError({ kind: 'config', ...opts });
}

/**
 * The errno of a thrown value, when it carries one.
 *
 * Every rejection `node:fs/promises` produces carries a string `code` — a
 * `SystemError` for an I/O failure, an argument `TypeError`/`RangeError`
 * otherwise — so at a site whose only source of errors is `fs`, this never
 * answers `undefined`. Callers that need a code to put in a message or a log
 * field go through {@link errnoFor}, which turns that "never" into a type.
 */
function errnoOf(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const { code } = err as { code?: unknown };
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/**
 * The code to report for a thrown value: its cause's errno, else its own, else
 * `'unknown'`.
 *
 * The cause comes first because the errors this module raises are wrapping
 * errors: a `TikTokError` from `readEnvFile` carries `env_file_unreadable` in
 * its own `code` and the errno that caused it one level down, and the operator
 * wants the errno. A parse failure has no errno cause, so it reports its own
 * code (`env_file_malformed`) instead, and an `fs` rejection — which has no
 * `cause` at all — reports the errno it carries.
 *
 * This exists as one function rather than as a `?? 'unknown'` written out at
 * each warning site because only one of those sites can reach the fallback: an
 * `fs` rejection always carries an errno, while the injected `rename` seam can
 * reject with anything, including a codeless `Error` or a value that is not an
 * `Error` at all (CC-H3). Repeating the chain per site put five unreachable
 * fallbacks in the file and excluded five whole lines from coverage to hide
 * them — including the two arms here that tests do drive. Written once, every
 * arm is on a path some test takes.
 */
export function errnoFor(err: unknown): string {
  const cause = err instanceof Error ? err.cause : undefined;
  return errnoOf(cause) ?? errnoOf(err) ?? 'unknown';
}

/** Is this key one this build understands? Unknown ones are kept, not dropped. */
function isKnownKey(key: string): boolean {
  if (!key.startsWith('TT_')) return false;
  if (knownSettingVars().has(key)) return true;
  if (key === APP_KEY_NAME.clientKey || key === APP_KEY_NAME.clientSecret) return true;
  for (const suffix of Object.values(TOKEN_KEY_SUFFIX)) {
    if (key === `TT_${suffix}`) return true;
  }
  return PROFILE_KEY.test(key);
}

function parseSnapshot(path: string, text: string, mode: number): ExistingEnvFile {
  const rawLines = splitLines(text);
  const lines: EnvLine[] = [];
  const values = new Map<string, string>();
  const warnings: string[] = [];
  const duplicates = new Set<string>();
  const unknown: string[] = [];
  let crlf = 0;

  rawLines.forEach((raw, index) => {
    if (raw.eol === '\r\n') crlf += 1;
    const trimmed = raw.text.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      lines.push({ text: raw.text, eol: raw.eol });
      return;
    }

    const match = KEY_LINE.exec(raw.text.trim()) as KeyLineMatch | null;
    if (match === null) {
      // CC-F1: a malformed line is an error that names the line number.
      throw configError({
        code: 'env_file_malformed',
        message: `${path}: line ${String(index + 1)} is not a comment and not a KEY=value assignment`,
        remediation:
          'Fix or remove that line. Comments must start with # on their own line; values may not span lines.',
      });
    }

    const [, prefix, key, rawValue] = match;
    // CC-F4: a per-profile key is read and written in any case, so its case
    // variants are one key — a duplicate of each other, filed under the
    // canonical spelling, the last occurrence winning like any other (CC-F1).
    const name = PROFILE_KEY.test(key) ? key.toUpperCase() : key;

    if (values.has(name)) duplicates.add(name);
    values.set(name, unquote(rawValue)); // CC-F1: last wins.
    if (!isKnownKey(key) && key.startsWith('TT_')) unknown.push(key);

    lines.push(
      prefix === undefined
        ? { text: raw.text, eol: raw.eol, key }
        : { text: raw.text, eol: raw.eol, key, prefix },
    );
  });

  if (duplicates.size > 0) {
    warnings.push(
      `${path}: duplicate keys, last occurrence wins: ${[...duplicates].sort().join(', ')}`,
    );
  }
  if (unknown.length > 0) {
    warnings.push(
      `${path}: unknown TT_ keys ignored (kept on rewrite): ${[...new Set(unknown)].sort().join(', ')}`,
    );
  }

  const declared = values.get('TT_CONFIG_SCHEMA');
  const declaredSchema =
    declared !== undefined && /^\d+$/.test(declared.trim())
      ? Number(declared.trim())
      : undefined;
  if (declared !== undefined && declaredSchema === undefined) {
    warnings.push(
      `${path}: TT_CONFIG_SCHEMA is not a number, reading as ${String(CONFIG_SCHEMA_VERSION)}`,
    );
  }

  const snapshot: ExistingEnvFile = {
    path,
    exists: true,
    values,
    schema: declaredSchema ?? CONFIG_SCHEMA_VERSION,
    warnings,
    lines,
    eol: crlf > 0 && crlf * 2 >= rawLines.length ? '\r\n' : '\n',
    ...(declaredSchema === undefined ? {} : { declaredSchema }),
    mode,
  };
  return snapshot;
}

/**
 * Read and parse the env file (CC-F1).
 *
 * A missing file is not an error — the process environment may carry everything.
 * An unreadable file *is* one: silently continuing would look exactly like "you
 * are not logged in" while the tokens sit right there.
 *
 * Warnings (duplicate keys, unknown `TT_*` keys) are returned on the snapshot
 * rather than logged, so this function stays pure and the composition root
 * decides when and how loudly to report them.
 */
export async function readEnvFile(path: string): Promise<EnvFileSnapshot> {
  let text: string;
  let mode: number;
  try {
    // One `open`, not a `readFile` plus a `stat`: two lookups can land on two
    // different inodes, and a file removed between them would be reported as
    // "no file yet" — the "you are not logged in" answer this function exists to
    // avoid — with the tokens it had just read in hand.
    const handle = await open(path, 'r');
    try {
      text = await handle.readFile('utf8');
      mode = (await handle.stat()).mode & 0o777;
    } finally {
      await handle.close();
    }
  } catch (err) {
    const code = errnoFor(err);
    if (code === 'ENOENT') {
      return {
        path,
        exists: false,
        values: new Map(),
        schema: CONFIG_SCHEMA_VERSION,
        warnings: [],
        lines: [],
        eol: '\n',
      };
    }
    throw configError({
      code: 'env_file_unreadable',
      message: `${path}: cannot be read (${code})`,
      remediation:
        code === 'EACCES'
          ? 'Fix the file permissions (it should be readable by you and mode 0600), or point TT_ENV_FILE at a readable path.'
          : 'Check TT_ENV_FILE and the file itself, then retry.',
      cause: err,
    });
  }

  return parseSnapshot(path, text, mode);
}

/**
 * The environment as a reader should see it: the env file first, the process
 * environment on top.
 *
 * Precedence is presence-based (CC-F2): a key that *exists* in the process
 * environment wins even when its value is empty, because "exported empty" is a
 * deliberate statement — so every own environment key is copied, even one
 * whose value is `undefined`. A per-profile key is read in any case
 * (CC-F4), so an environment `TT_PROFILE_work_ACCESS_TOKEN` shadows the file's
 * `TT_PROFILE_WORK_ACCESS_TOKEN` as well: copied side by side, the exact
 * spelling would let the file win over the environment.
 *
 * On win32 the environment itself is case-insensitive — `process.env.TT_CLIENT_KEY`
 * reads a variable set as `tt_client_key` — but the plain object returned here
 * is not, so every `TT_`-prefixed environment key is copied under its upper-case
 * spelling and shadows the file in any case, as the OS would.
 *
 * Returns a copy; `process.env` is never mutated.
 *
 * @param platform Injected so the win32 branch is testable on every OS leg.
 */
export function overlayEnvFile(
  env: NodeJS.ProcessEnv,
  snapshot: EnvFileSnapshot,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const foldAll = platform === 'win32';
  const folded = (key: string): boolean =>
    foldAll ? TT_KEY.test(key) : PROFILE_KEY.test(key);
  const shadowed = new Set(
    Object.keys(env)
      .filter(folded)
      .map((key) => key.toUpperCase()),
  );
  const merged: NodeJS.ProcessEnv = {};
  for (const [key, value] of snapshot.values) {
    if (!shadowed.has(key.toUpperCase())) merged[key] = value;
  }
  for (const [key, value] of Object.entries(env)) {
    merged[foldAll && folded(key) ? key.toUpperCase() : key] = value;
  }
  return merged;
}

// ---------------------------------------------------------------------------
// profiles
// ---------------------------------------------------------------------------

/**
 * The canonical spelling of a profile name, unvalidated: what a caller-given
 * `account` is compared by, so `work`, ` Work ` and `WORK` name one profile.
 */
export function canonicalProfileName(name: string): string {
  return name.trim().toUpperCase();
}

/** Upper-case and validate a profile name (CC-F4). */
export function normalizeProfileName(name: string): string {
  const normalized = canonicalProfileName(name);
  if (!PROFILE_NAME.test(normalized)) {
    throw configError({
      code: 'invalid_profile_name',
      message: `invalid profile name ${JSON.stringify(name)}: expected [A-Z0-9_]+`,
      remediation:
        'Use letters, digits and underscores only, e.g. TT_PROFILE_WORK_ACCESS_TOKEN.',
    });
  }
  return normalized;
}

/**
 * Every profile that exists: the implicit `DEFAULT` plus each `TT_PROFILE_<NAME>_*`
 * declaration, from the env file and the process environment alike.
 *
 * @throws TikTokError when a profile is literally named `DEFAULT` — it collides
 *   with the implicit default sextet, so half its keys would be read from the
 *   bare names and half from the prefixed ones (CC-F4).
 */
export function listProfiles(
  snapshot: EnvFileSnapshot,
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  const found = new Set<string>([DEFAULT_PROFILE]);
  const keys = [...snapshot.values.keys(), ...Object.keys(env)];
  for (const key of keys) {
    const match = PROFILE_KEY.exec(key) as ProfileKeyMatch | null;
    if (match === null) continue;
    const name = match[1].toUpperCase();
    if (name === DEFAULT_PROFILE) {
      throw configError({
        code: 'invalid_profile_name',
        message: `${key} declares a profile named ${DEFAULT_PROFILE}, which collides with the implicit default profile`,
        remediation: `Remove the TT_PROFILE_${DEFAULT_PROFILE}_* keys and use the bare TT_ACCESS_TOKEN/TT_REFRESH_TOKEN/… sextet, or rename the profile.`,
      });
    }
    found.add(name);
  }
  return [...found].sort();
}

/**
 * The value of `key` in one source, `undefined` when the source lacks it.
 *
 * `listProfiles` declares a profile from a `TT_PROFILE_<NAME>_*` key in any
 * case (CC-F4), so the read has to find that same key: an exact match wins,
 * and a per-profile key otherwise matches its canonical upper-case spelling.
 * The shared app keys stay exact — they declare nothing.
 */
function presentValue(
  key: string,
  keys: Iterable<string>,
  get: (key: string) => string | undefined,
): string | undefined {
  const exact = get(key);
  if (exact !== undefined || !PROFILE_KEY.test(key)) return exact;
  for (const candidate of keys) {
    if (candidate.toUpperCase() === key) return get(candidate);
  }
  return undefined;
}

/** A full date-time with an explicit zone — what `toISOString` writes, or an offset. */
const ISO_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

// Check the written date before applying the offset. Date.parse rolls some invalid days forward.
function hasCalendarDate(value: string): boolean {
  if (Number.isNaN(Date.parse(value))) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.toISOString().slice(0, 10) === value.slice(0, 10);
}

const APP_SETUP_GUIDANCE =
  'Create an app at developers.tiktok.com, then set TT_CLIENT_KEY and TT_CLIENT_SECRET in the owner-only env file ' +
  '(TT_ENV_FILE, ~/.config/tiktok-mcp-ai/.env or %LOCALAPPDATA%\\tiktok-mcp-ai\\.env on Windows). ' +
  'Then run tiktok-mcp-ai login.';

/**
 * Read one profile's credentials.
 *
 * Per-key precedence is presence-based (CC-F2): a key that exists in the process
 * environment wins over the env file even when its value is empty, because
 * "exported empty" is a deliberate statement. An empty value then reads as
 * *absent* for the optional token fields (there is no such thing as an empty
 * token) and is rejected for the required app credentials.
 *
 * @param env Injected for tests; defaults to `process.env`.
 * @throws TikTokError `kind: "config"` — unknown profile (listing the ones that
 *   do exist, CC-F4), missing app credentials, or a non-ISO-8601 expiry (CC-H2).
 */
export function readProfile(
  name: string,
  snapshot: EnvFileSnapshot,
  env: NodeJS.ProcessEnv = process.env,
): ProfileCredentials {
  const profile = normalizeProfileName(name);
  const profiles = listProfiles(snapshot, env);
  if (!profiles.includes(profile)) {
    throw configError({
      code: 'unknown_profile',
      message: `unknown profile ${profile}; profiles that exist: ${profiles.join(', ')}`,
      remediation: `Set TT_ACTIVE_PROFILE to one of those, or run "tiktok-mcp-ai login --profile ${profile}" to create it.`,
    });
  }

  /** Presence-based per-key overlay: process env first, then the file (CC-F2). */
  const lookup = (key: string): string | undefined => {
    const raw =
      presentValue(key, Object.keys(env), (k) => env[k]) ??
      presentValue(key, snapshot.values.keys(), (k) => snapshot.values.get(k));
    if (raw === undefined) return undefined;
    const value = raw.trim();
    return value === '' ? undefined : value;
  };

  const problems: string[] = [];
  const clientKey = lookup(envKeyFor(profile, 'clientKey'));
  const clientSecret = lookup(envKeyFor(profile, 'clientSecret'));
  if (clientKey === undefined) problems.push(APP_KEY_NAME.clientKey);
  if (clientSecret === undefined) problems.push(APP_KEY_NAME.clientSecret);
  if (clientKey === undefined || clientSecret === undefined) {
    throw configError({
      code: 'missing_credentials',
      message: `missing TikTok app credentials: ${problems.join(', ')}`,
      remediation: APP_SETUP_GUIDANCE,
    });
  }
  // Every path to the app secret runs through here, so this is where it becomes a
  // secret: a later stack trace or echoed form body must come out masked.
  registerSecret(clientSecret);

  /**
   * CC-H2: persisted times are ISO-8601 UTC; a value that cannot be parsed would
   * become NaN at comparison time. `Date.parse` alone is not the check: it reads
   * a zone-less `2026-10-17T10:00:00` as local time, and any locale-ish string
   * it happens to accept, so the shape is matched first.
   */
  const timestamp = (
    field: 'accessExpiresAt' | 'refreshExpiresAt',
  ): string | undefined => {
    const key = envKeyFor(profile, field);
    const value = lookup(key);
    if (value === undefined) return undefined;
    if (!ISO_INSTANT.test(value) || !hasCalendarDate(value)) {
      throw configError({
        code: 'invalid_timestamp',
        message: `${key}: expected an ISO-8601 UTC timestamp, got ${JSON.stringify(value)}`,
        remediation:
          'Remove that key and re-run login; expiries are written by login/refresh.',
      });
    }
    return value;
  };

  const accessToken = lookup(envKeyFor(profile, 'accessToken'));
  const refreshToken = lookup(envKeyFor(profile, 'refreshToken'));
  const openId = lookup(envKeyFor(profile, 'openId'));
  const scopes = lookup(envKeyFor(profile, 'scopes'));
  const accessExpiresAt = timestamp('accessExpiresAt');
  const refreshExpiresAt = timestamp('refreshExpiresAt');

  return {
    clientKey,
    clientSecret,
    ...(accessToken === undefined ? {} : { accessToken }),
    ...(accessExpiresAt === undefined ? {} : { accessExpiresAt }),
    ...(refreshToken === undefined ? {} : { refreshToken }),
    ...(refreshExpiresAt === undefined ? {} : { refreshExpiresAt }),
    ...(openId === undefined ? {} : { openId }),
    ...(scopes === undefined
      ? {}
      : {
          scopes: scopes
            .split(',')
            .map((scope) => scope.trim())
            .filter((scope) => scope !== ''),
        }),
  };
}
