import { type Clock, systemClock } from '../clock.js';
import { type Logger, createLogger } from '../log.js';
import { TikTokError } from '../errors.js';
import {
  PROFILE_KEY,
  type EnvFileSnapshot,
  type EnvLine,
  errnoFor,
  type ProfileCredentials,
  normalizeProfileName,
  readEnvFile,
  CONFIG_SCHEMA_VERSION,
  configError,
  TOKEN_KEY_SUFFIX,
  type TokenField,
  envKeyFor,
  APP_KEY_NAME,
  type AppField,
} from './document.js';
import { canonicalPath } from '../env-lock.js';
import { dirname, join } from 'node:path';
import {
  rename,
  mkdir,
  chmod,
  type FileHandle,
  open,
  rm,
  readFile,
} from 'node:fs/promises';

/** Modes are documented in CONFIGURATION.md § Location and asserted POSIX-only (CC-F3). */
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

/** CC-H3: `rename` retried ×3 at these delays before degrading. */
const RENAME_RETRY_DELAYS_MS = [50, 100, 200] as const;

/** Errno values that mean "someone else is holding the file right now". */
const RENAME_RETRY_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES']);

// ---------------------------------------------------------------------------
// writing
// ---------------------------------------------------------------------------

/** Options are additive to the contract signature; every one of them is a test seam. */
export interface PersistOptions {
  clock?: Clock;
  logger?: Logger;
  /** Injected to exercise the CC-H3 EPERM/EBUSY ladder on a POSIX CI leg. */
  rename?: (from: string, to: string) => Promise<void>;
  platform?: NodeJS.Platform;
}

let fallbackLogger: Logger | undefined;
function defaultLogger(): Logger {
  fallbackLogger ??= createLogger();
  return fallbackLogger;
}

/** Distinct temp names without a clock or a random source (both are banned/seamed). */
let tempCounter = 0;

/**
 * How many temp names one write tries. The counter restarts with the process,
 * and a container's server is PID 1 every time, so a temp file a killed run
 * left behind sits exactly where the next run's first write looks.
 */
const TEMP_NAME_ATTEMPTS = 8;

/** Render a value so that parsing it back yields exactly what was passed in. */
function formatValue(key: string, value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new TikTokError({
      kind: 'internal',
      code: 'invalid_env_value',
      message: `${key}: value contains a line break and cannot be stored in the env file`,
    });
  }
  const quoted = value !== value.trim();
  const first = value[0];
  const looksQuoted =
    value.length >= 2 && (first === '"' || first === "'") && value.endsWith(first);
  return quoted || looksQuoted ? `"${value}"` : value;
}

/**
 * The update a document key receives, by the key it is filed under. A
 * per-profile key is the one `presentValue` reads in any case (CC-F4), so it
 * is written in any case too — as its canonical spelling, or a hand-written
 * `TT_PROFILE_work_REFRESH_TOKEN` would outlive the revoke meant to clear it.
 */
function updateKey(
  key: string,
  updates: ReadonlyMap<string, string>,
): string | undefined {
  if (updates.has(key)) return key;
  const canonical = key.toUpperCase();
  return PROFILE_KEY.test(key) && updates.has(canonical) ? canonical : undefined;
}

/**
 * Merge `updates` into the document: rewrite each key's last occurrence in
 * place, drop its earlier duplicates (a stale secret must not linger), append
 * whatever is new. Untouched lines are copied verbatim.
 */
function applyUpdates(
  snapshot: EnvFileSnapshot,
  updates: ReadonlyMap<string, string>,
): string {
  const lines: (EnvLine | undefined)[] = [...snapshot.lines];
  const pending = new Map(updates);
  const rewritten = new Set<string>();

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line?.key === undefined) continue;
    const key = updateKey(line.key, pending);
    if (key === undefined) continue;

    if (rewritten.has(key)) {
      lines[i] = undefined; // an earlier duplicate of a key we just rewrote
      continue;
    }
    lines[i] = {
      text: `${line.prefix ?? ''}${key}=${formatValue(key, pending.get(key) as string)}`,
      eol: line.eol === '' ? snapshot.eol : line.eol,
      key,
      ...(line.prefix === undefined ? {} : { prefix: line.prefix }),
    };
    rewritten.add(key);
  }
  for (const key of rewritten) pending.delete(key);

  const kept = lines.filter((line): line is EnvLine => line !== undefined);
  if (pending.size > 0) {
    // Terminate the previous last line before appending to it.
    const last = kept.at(-1);
    if (last !== undefined && last.eol === '') {
      kept[kept.length - 1] = { ...last, eol: snapshot.eol };
    }
    for (const [key, value] of pending) {
      kept.push({ text: `${key}=${formatValue(key, value)}`, eol: snapshot.eol, key });
    }
  }

  return kept.map((line) => `${line.text}${line.eol}`).join('');
}

/**
 * Write `contents` to `path` atomically: a fresh `0600` temp file in the same
 * directory, fsync'd, then `rename`d over the target (CONFIGURATION.md § Writes).
 *
 * @returns `false` when the write had to be abandoned — the caller degrades to
 *   in-memory state (CC-H3), it never throws for an I/O failure.
 */
async function atomicWrite(
  path: string,
  contents: string,
  opts: Required<Pick<PersistOptions, 'clock' | 'logger' | 'platform'>> &
    Pick<PersistOptions, 'rename'>,
): Promise<boolean> {
  // A symlinked env file (a dotfiles repo, a mounted secret) is written through
  // to its target: renaming onto the link itself would replace it with a
  // regular file and silently fork the credentials. A dangling link is followed
  // too — its target directory is created below — and the spelling matches the
  // one `withEnvLock` keys its lock on.
  const target = await canonicalPath(path);
  const dir = dirname(target);
  const doRename = opts.rename ?? rename;
  let temp = '';

  try {
    const created = await mkdir(dir, { recursive: true, mode: DIR_MODE });
    // Only the directory we just created is ours to harden — never a parent
    // like ~/.config that other tools share.
    if (created !== undefined && opts.platform !== 'win32') await chmod(dir, DIR_MODE);

    // Exclusive: never follow or reuse whatever already sits at the temp name —
    // a planted symlink there would otherwise receive the tokens. An occupied
    // name is not ours to remove either, so the next one is tried instead.
    let handle: FileHandle | undefined;
    for (let attempt = 1; handle === undefined; attempt += 1) {
      tempCounter += 1;
      const candidate = join(
        dir,
        `.env.tmp-${String(process.pid)}-${String(tempCounter)}`,
      );
      try {
        handle = await open(candidate, 'wx', FILE_MODE);
        temp = candidate;
      } catch (err) {
        if (errnoFor(err) !== 'EEXIST' || attempt === TEMP_NAME_ATTEMPTS) throw err;
      }
    }
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (err) {
    opts.logger.warn('env file write failed, keeping state in memory only', {
      path,
      code: errnoFor(err),
    });
    if (temp !== '') await rm(temp, { force: true }).catch(() => undefined);
    return false;
  }

  for (let attempt = 0; ; attempt += 1) {
    try {
      await doRename(temp, target);
      // Unconditional per CC-H3: a no-op on win32, the real guarantee on POSIX.
      await chmod(target, FILE_MODE).catch((err: unknown) => {
        opts.logger.warn('could not set env file mode', {
          path,
          code: errnoFor(err),
        });
      });
      return true;
    } catch (err) {
      const code = errnoFor(err);
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !RENAME_RETRY_CODES.has(code)) {
        opts.logger.warn('env file rename failed, keeping state in memory only', {
          path,
          code,
          attempts: attempt + 1,
        });
        await rm(temp, { force: true }).catch(() => undefined);
        return false;
      }
      // CC-H3: on Windows a scanner or an open editor holds the file for a few
      // hundred milliseconds; three bounded retries outlive that.
      await opts.clock.sleep(delay);
    }
  }
}

/**
 * Merge `patch` into `profile`'s keys and rewrite the env file.
 *
 * The caller **must** hold `withEnvLock(path, …)`: this is read-merge-write and
 * two unsynchronized writers would lose one of the updates (CC-A2/CC-F5).
 *
 * Only fields present in `patch` are written; a patch never deletes keys.
 *
 * @returns `{ persisted: false }` when the file could not be read or updated. The
 *   caller keeps using the in-memory value and the failure is a warning, never a
 *   failed tool call (CC-H3).
 * @throws TikTokError when the file declares a schema newer than this build
 *   understands — a refusal to write, not a failure to write.
 */
export async function persistProfilePatch(
  path: string,
  profile: string,
  patch: Partial<ProfileCredentials>,
  opts: PersistOptions = {},
): Promise<{ persisted: boolean }> {
  const name = normalizeProfileName(profile);
  const logger = opts.logger ?? defaultLogger();
  const platform = opts.platform ?? process.platform;

  // CC-H3 covers the read half of read-merge-write too: a path component that is
  // really a file (ENOTDIR), or a file this process may not read (EACCES), must
  // degrade to a warning exactly as a failed rename does. Returning here is also
  // the safe answer on its own merits — a document we cannot read is one we must
  // not overwrite with a fresh one. Startup callers still read through
  // `readEnvFile` directly and still get the error.
  let snapshot: EnvFileSnapshot;
  try {
    snapshot = await readEnvFile(path);
  } catch (err) {
    logger.warn('env file could not be read, keeping state in memory only', {
      path,
      code: errnoFor(err),
    });
    return { persisted: false };
  }

  if (snapshot.schema > CONFIG_SCHEMA_VERSION) {
    throw configError({
      code: 'config_schema_too_new',
      message: `${path}: TT_CONFIG_SCHEMA=${String(snapshot.schema)} was written by a newer version of tiktok-mcp-ai (this build understands ${String(CONFIG_SCHEMA_VERSION)}); refusing to write`,
      remediation:
        'This config was written by a newer version — update: `npx tiktok-mcp-ai@latest`.',
    });
  }

  const updates = new Map<string, string>();
  for (const field of Object.keys(TOKEN_KEY_SUFFIX) as TokenField[]) {
    const value = patch[field];
    if (value === undefined) continue;
    updates.set(envKeyFor(name, field), Array.isArray(value) ? value.join(',') : value);
  }
  for (const field of Object.keys(APP_KEY_NAME) as AppField[]) {
    const value = patch[field];
    if (value !== undefined) updates.set(envKeyFor(name, field), value);
  }
  if (updates.size === 0) return { persisted: true };

  // Written on every save (CONFIGURATION.md § Schema versioning).
  updates.set('TT_CONFIG_SCHEMA', String(CONFIG_SCHEMA_VERSION));

  // The first save that moves the marker keeps one copy of the old file, so an
  // upgrade is recoverable. Never migrate on read.
  if (
    snapshot.exists &&
    snapshot.declaredSchema !== undefined &&
    snapshot.declaredSchema !== CONFIG_SCHEMA_VERSION
  ) {
    const backup = `${path}.pre-schema${String(snapshot.declaredSchema)}`;
    try {
      // Created owner-only by the `open` itself, never copied and then
      // tightened: `copyFile` makes the copy at the umask's mode, and for the
      // moment before a `chmod` a file of tokens would be readable by other
      // accounts. `'wx'` keeps COPYFILE_EXCL's promise — an existing copy is
      // never overwritten (EEXIST below). The source is read first, so a read
      // failure cannot leave an empty backup behind that EEXIST would later
      // mistake for a kept copy.
      const bytes = await readFile(path);
      const handle = await open(backup, 'wx', FILE_MODE);
      try {
        await handle.writeFile(bytes);
      } finally {
        await handle.close();
      }
      // The umask can only have narrowed 0600; this pins it to exactly 0600.
      if (platform !== 'win32') await chmod(backup, FILE_MODE);
    } catch (err) {
      // EEXIST means the copy is already there from an earlier attempt, which is
      // the outcome this wanted; anything else is worth a word to the operator.
      const code = errnoFor(err);
      if (code !== 'EEXIST') {
        logger.warn('could not keep a pre-upgrade copy of the env file', {
          path: backup,
          code,
        });
      }
    }
  }

  const contents = applyUpdates(snapshot, updates);
  const persisted = await atomicWrite(path, contents, {
    clock: opts.clock ?? systemClock,
    logger,
    platform,
    ...(opts.rename === undefined ? {} : { rename: opts.rename }),
  });
  return { persisted };
}
