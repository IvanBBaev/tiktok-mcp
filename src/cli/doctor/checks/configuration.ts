import { chmod, readdir, stat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { CONFIG_SCHEMA_VERSION } from '../../../core/config.js';
import { DEFAULT_STALE_MS, canonicalPath, envLockDir } from '../../../core/env-lock.js';
import { APPLY_AUDIT_NOTICE, resolveEnabledPackages } from '../../../core/settings.js';
import { CLI_NAME } from '../../index.js';
import { ask } from '../../prompt.js';
import {
  type Finding,
  ok,
  info,
  warn,
  findingFromError,
  hasCode,
  type Check,
  humanDuration,
  octal,
  quote,
  describeError,
  loginCommand,
} from '../shared.js';

export const envFileCheck: Check = {
  id: 'env-file',
  title: 'env file',
  run: async (ctx) => {
    const findings: Finding[] = [
      ctx.snapshot.exists
        ? ok(`found at ${ctx.envFilePath}`)
        : // CC-F1: a missing file is legal — the process environment may carry
          // everything. It is still the first thing to know when nothing works.
          info(
            `no file at ${ctx.envFilePath}; configuration comes from the process environment only`,
            hasCode(ctx.credentialsError, 'missing_credentials')
              ? 'Set TT_CLIENT_KEY and TT_CLIENT_SECRET in this owner-only env file before login.'
              : `Run ${loginCommand(ctx.profile)} to create it.`,
          ),
    ];
    // Duplicate keys, unknown `TT_*` keys, an unparseable TT_CONFIG_SCHEMA (CC-F1).
    for (const warning of ctx.snapshot.warnings) findings.push(warn(warning));
    return await Promise.resolve(findings);
  },
};

/**
 * CC-F3 — permissions drift.
 *
 * On POSIX any mode other than `0600` is a warning with a `chmod` remediation,
 * and on a terminal doctor offers to apply it. On Windows the mode is
 * meaningless (`chmod` is a no-op there), so the row is an info line carrying
 * the optional hardening command as **text**: the server never runs `icacls`
 * (CONFIGURATION.md § Permissions).
 */
export const permissionsCheck: Check = {
  id: 'permissions',
  title: 'permissions',
  run: async (ctx) => {
    if (!ctx.snapshot.exists) return [];

    if (ctx.platform === 'win32') {
      return [
        info(
          'not checked on Windows; the file inherits the ACLs of your user profile',
          `Optional hardening: icacls ${quote(ctx.envFilePath)} /inheritance:r /grant:r "%USERNAME%":F`,
        ),
      ];
    }

    // `EnvFileSnapshot` is discriminated on `exists`, so the guard above has
    // already narrowed this to the arm that read a real file and `mode` is a
    // `number` — there is no "no mode" case left to defend against.
    const mode = ctx.snapshot.mode;
    if ((mode & 0o777) === 0o600) return [ok(`mode ${octal(mode)}`)];

    const chmodLine = `chmod 600 ${quote(ctx.envFilePath)}`;
    const problem =
      `mode ${octal(mode)} — this file holds refresh tokens and is readable by ` +
      'other accounts on this machine';

    if (!ctx.io.isTTY) return [warn(problem, chmodLine)];

    const answer = await ask(ctx.deps, `${problem}\nFix it now with chmod 600? [y/N] `);
    if (!/^y(es)?$/i.test(answer.trim())) return [warn(problem, chmodLine)];
    try {
      await chmod(ctx.envFilePath, 0o600);
      return [ok(`mode fixed to 0600 (was ${octal(mode)})`)];
    } catch (err) {
      return [warn(`${problem}; the fix failed: ${describeError(err)}`, chmodLine)];
    }
  },
};

export const schemaCheck: Check = {
  id: 'config-schema',
  title: 'config schema',
  run: async (ctx) => {
    const findings: Finding[] = [];
    const declared = ctx.snapshot.declaredSchema;
    if (declared !== undefined && declared > CONFIG_SCHEMA_VERSION) {
      // Reads stay best-effort, writes are refused (CONFIGURATION.md § Schema).
      findings.push(
        warn(
          `TT_CONFIG_SCHEMA=${String(declared)} was written by a newer version of this tool ` +
            `(this build understands ${String(CONFIG_SCHEMA_VERSION)}); reads still work, ` +
            'writes are refused',
          `npm install -g ${CLI_NAME}@latest`,
        ),
      );
    } else {
      findings.push(ok(`version ${String(ctx.snapshot.schema)}`));
    }

    const backups = await schemaBackups(ctx.envFilePath);
    if (backups.length > 0) {
      findings.push(
        info(
          `leftover pre-migration backup(s): ${backups.join(', ')}`,
          'They hold credentials from before a schema migration — delete them once you no longer need them.',
        ),
      );
    }
    return findings;
  },
};

/** `<envfile>.pre-schema<N>` siblings left behind by a migrating write. */
export async function schemaBackups(envFilePath: string): Promise<string[]> {
  const prefix = `${basename(envFilePath)}.pre-schema`;
  try {
    const entries = await readdir(dirname(envFilePath));
    return entries.filter((entry) => entry.startsWith(prefix)).sort();
  } catch {
    // No directory, or no permission to list it — the env-file row already said
    // everything worth saying about that.
    return [];
  }
}

export const settingsCheck: Check = {
  id: 'settings',
  title: 'settings',
  run: async (ctx) => {
    // CC-F6: `loadSettings` aggregates every bad `TT_*` variable into one error,
    // so this single row lists them all.
    if (ctx.settings === undefined) return [findingFromError(ctx.settingsError)];
    const settings = ctx.settings;
    const packages = resolveEnabledPackages(settings);
    if (packages.length === 0) {
      return [
        warn(
          'no tool package is enabled, so the server would expose no tools at all',
          'Widen TT_TOOL_PACKAGES (default: core), or shorten TT_PACKAGES_DENY.',
        ),
      ];
    }
    return await Promise.resolve([
      ok(
        `write mode ${settings.writeMode}, log level ${settings.logLevel}, ` +
          `packages ${packages.join(', ')}`,
      ),
      ...(settings.writeMode === 'apply' && packages.includes('publish-write')
        ? [
            warn(
              'TT_WRITE_MODE=apply is for trusted automation only. ' + APPLY_AUDIT_NOTICE,
            ),
          ]
        : []),
    ]);
  },
};

/**
 * CC-F5 — a lock left behind by a crashed writer. `doctor` only reports it: the
 * next writer breaks a stale lock by itself, so there is nothing to repair here
 * and no reason to race that writer for the right to do it.
 */
export const envLockCheck: Check = {
  id: 'env-lock',
  title: 'env lock',
  run: async (ctx) => {
    const lockDir = envLockDir(await canonicalPath(ctx.envFilePath));
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(lockDir)).mtimeMs;
    } catch {
      return [ok('not held')];
    }
    // Liveness is mtime-only, never a PID (`core/env-lock`): a heartbeat that
    // stopped is the whole signal, and the holder file stays private to it.
    const staleMs = ctx.settings?.envLockStaleMs ?? DEFAULT_STALE_MS;
    const age = ctx.clock.now() - mtimeMs;
    if (age > staleMs) {
      return [
        warn(
          `a stale lock has been held for ${humanDuration(age)} at ${lockDir}; its writer is ` +
            'gone and the next writer will break it',
          `If nothing is writing right now you may remove it: rm -rf ${quote(lockDir)}`,
        ),
      ];
    }
    return [
      info(
        `held right now (${humanDuration(age)} old) — a login or token refresh is running`,
      ),
    ];
  },
};
