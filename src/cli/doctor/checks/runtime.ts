import { lstat, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DEFAULT_STALE_MS, canonicalPath, envLockDir } from '../../../core/env-lock.js';
import { isLoopbackHost } from '../../../core/settings.js';
import {
  foldAttempts,
  journalExists,
  readMerged,
  resolveJournalPath,
  type JournalOptions,
} from '../../../mcp/journal.js';
import { resolveSchedulePath } from '../../../mcp/schedule.js';
import { resolveWebhookLogPath } from '../../../mcp/webhook.js';
import { CLI_NAME } from '../../index.js';
import {
  type Finding,
  ok,
  info,
  warn,
  fail,
  type DoctorContext,
  type Check,
  unit,
  humanDuration,
  quote,
  describeError,
} from '../shared.js';
import { schemaBackups } from './configuration.js';

export const mediaRootCheck: Check = {
  id: 'media-root',
  title: 'media root',
  run: async (ctx) => {
    const root = ctx.settings?.mediaRoot;
    if (root === undefined) {
      return [
        info(
          'TT_MEDIA_ROOT is not set — file uploads stay disabled until it is',
          'Point it at a dedicated media folder (never at your home directory).',
        ),
      ];
    }
    try {
      const stats = await stat(root);
      if (!stats.isDirectory()) return [fail(`TT_MEDIA_ROOT=${root} is not a directory`)];
      return [ok(root)];
    } catch (err) {
      return [
        fail(
          `TT_MEDIA_ROOT=${root} cannot be read: ${describeError(err)}`,
          'Create the directory, or unset TT_MEDIA_ROOT to disable file uploads.',
        ),
      ];
    }
  },
};

/**
 * Rotation's own lock, `journal.ndjson.lock` (`mcp/journal`). A leftover one
 * costs nothing but the rotation — appends never take it — and the next
 * rotation breaks it once stale, so like the env-lock row this only reports.
 * Rotation passes no `staleMs`, so the module default applies here, not
 * `TT_ENV_LOCK_STALE_MS`.
 */
async function journalLockFinding(
  ctx: DoctorContext,
  journalPath: string,
): Promise<Finding | undefined> {
  const lockDir = envLockDir(await canonicalPath(journalPath));
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(lockDir)).mtimeMs;
  } catch {
    return undefined;
  }
  const age = ctx.clock.now() - mtimeMs;
  if (age > DEFAULT_STALE_MS) {
    return warn(
      `a stale rotation lock has been held for ${humanDuration(age)} at ${lockDir}; ` +
        'the journal is not rotated until the next rotation breaks it',
      `If no server is running you may remove it: rm -rf ${quote(lockDir)}`,
    );
  }
  return info(`rotation lock held right now (${humanDuration(age)} old)`);
}

/**
 * CC-E10 — an intent with no outcome is a publish whose fate nobody knows, and
 * reconciling those is what this row is for.
 *
 * The reconciliation is `mcp/journal.ts`'s own — `readMerged` then
 * `foldAttempts`, the pair `tiktok_list_publish_journal` folds with, where
 * `"unknown"` is that module's derived outcome and not a second definition of
 * one. A parser here would be a second reader of the format, and the two would
 * part company on the first schema change. Unlike `mcp/http.ts` (see the
 * transport check) the import costs nothing at startup: `mcp/journal.ts` reaches
 * for `core/` only, all of which this command has already loaded.
 *
 * Both generations are read whole rather than tailed. A tail can cut an intent
 * away from its outcome and turn a finished attempt into a false `"unknown"` —
 * the one alarm this row must not raise.
 *
 * Deliberately not implemented: a grace period for an outcome that has not
 * landed *yet*. A publish running while doctor reads is counted as unresolved,
 * the conservative direction the duplicate guard also takes (CC-H1) — the false
 * alarm costs one `tiktok_get_publish_status` call, and the silence it would buy
 * costs a post nobody knows about.
 *
 * Nothing out of a record reaches the row: no `open_id`, no `publish_id`, no
 * title excerpt. Counts, and the path — the category the env-file, env-lock and
 * media-root rows already print, and the one CONTRIBUTING § "Reporting a bug"
 * tells the user to expect in shareable output.
 */
export const journalCheck: Check = {
  id: 'publish-journal',
  title: 'publish journal',
  run: async (ctx) => {
    const opts: JournalOptions = { envFile: ctx.envFilePath };
    const path = resolveJournalPath(opts);

    // An audit file this command cannot open is not a broken installation — the
    // server publishes fine without one — so this is a `warn` and not the `fail`
    // an uncaught throw would become. The thrown message is written for the
    // model ("Ask the user to check the file"); doctor is talking to that user
    // already, so the row says it in doctor's own voice.
    const read = await readMerged(opts).catch(() => undefined);
    if (read === undefined) {
      return [
        warn(
          `${path} exists but cannot be read, so no attempt in it could be reconciled`,
          'Check its owner and mode — the journal is written 0600 by the account that publishes.',
        ),
      ];
    }

    const attempts = foldAttempts(read.records);
    const unresolved = attempts.filter((attempt) => attempt.outcome === 'unknown').length;
    const findings: Finding[] = [];
    if (attempts.length === 0) {
      // A journal with no attempt in it is either a fresh install or a file
      // whose every line was unreadable; only `journalExists` tells those apart,
      // and neither is a check that passed — nothing was verified.
      findings.push(
        (await journalExists(opts))
          ? info(`${path} — no attempt is recorded in it yet`)
          : info('no publish has been recorded yet'),
      );
    } else if (unresolved === 0) {
      findings.push(
        ok(
          `${path} — ${unit(attempts.length, 'attempt', 'attempts')} recorded, ` +
            'every one with an outcome',
        ),
      );
    } else {
      findings.push(
        warn(
          `${path} — ${unit(attempts.length, 'attempt', 'attempts')} recorded, ` +
            `${String(unresolved)} without an outcome: the request may have been sent and ` +
            'no answer was recorded, so the post may exist',
          'Reconcile them with tiktok_list_publish_journal, then confirm each one with ' +
            'tiktok_get_publish_status or tiktok_list_videos.',
        ),
      );
    }
    const lock = await journalLockFinding(ctx, path);
    if (lock !== undefined) findings.push(lock);
    if (read.skippedLines > 0) {
      // Damage, not doubt: the attempts counted above are intact and a torn last
      // line is what a crash mid-append leaves. Nothing can repair it, which is
      // why this row carries no remediation and stays informational.
      findings.push(
        info(
          `${unit(read.skippedLines, 'unreadable line', 'unreadable lines')} skipped — ` +
            'usually a truncated last write after a crash',
        ),
      );
    }
    return findings;
  },
};

/** Metadata only, including retained files from disabled features. */
export const localDataCheck: Check = {
  id: 'local-data',
  title: 'local data',
  async run({ envFilePath: envFile }) {
    const journal = resolveJournalPath({ envFile });
    const webhook = resolveWebhookLogPath(envFile);
    const prefix = basename(envFile) + '.pre-schema';
    const paths = new Set([
      envFile,
      ...(await schemaBackups(envFile))
        .filter((name) => /^\d+$/.test(name.slice(prefix.length)))
        .map((name) => join(dirname(envFile), name)),
      resolveSchedulePath({ envFile }),
      journal,
      journal + '.1',
      webhook,
      webhook + '.1',
    ]);
    const findings: Finding[] = [];
    for (const path of paths) {
      const name = basename(path);
      try {
        const metadata = await lstat(path);
        findings.push(
          info(
            metadata.isFile()
              ? `${name} — ${unit(metadata.size, 'byte', 'bytes')}`
              : `${name} — not a regular file, size skipped`,
          ),
        );
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT')
          findings.push(info(`${name} — size unavailable`));
      }
    }
    return findings.length ? findings : [info('no local data files found')];
  },
};

export const transportCheck: Check = {
  id: 'transport',
  title: 'transport',
  run: async (ctx) => {
    const settings = ctx.settings;
    if (settings === undefined) return [];
    const proxyWarnings =
      ctx.proxyDisablesPin === true
        ? [
            warn(
              'The environment proxy disables DNS pinning for outbound requests.',
              'Verify that the proxy restricts the addresses it resolves, or disable the environment proxy.',
            ),
          ]
        : [];
    if (settings.transport !== 'http')
      return await Promise.resolve([ok('stdio'), ...proxyWarnings]);

    // Getting this far means the schema check passed, and `core/settings`
    // refuses an http transport with no `TT_HTTP_TOKEN`, or a bind past
    // loopback without the `TT_HTTP_INSECURE=1` acknowledgement (CC-G6). So the
    // work left here is not validation — it is telling the operator what this
    // configuration actually exposes, which is the one thing `doctor` can say
    // that a startup log line said only once, hours ago.
    // The path is written out rather than imported from `mcp/http.ts`: pulling
    // that module in would load the whole Streamable HTTP stack on every
    // `doctor` run, for one string that is also documented literally.
    //
    // Neither sentence says "bearer <word>": `core/redact` masks that shape
    // wherever it appears, so a report that used the phrase would render its own
    // prose as `bearer ***` (ARCHITECTURE § 10).
    const findings: Finding[] = [
      ok(
        `http on ${settings.httpHost}:${String(settings.port)}/mcp, ` +
          'TT_HTTP_TOKEN required on every request',
      ),
      ...proxyWarnings,
    ];
    // On loopback the flag is redundant (nothing needs acknowledging there), and
    // the bind is neither reachable off-box nor exposed to rebinding past the
    // pinned Host check, so neither warning would be true.
    if (settings.httpInsecure && !isLoopbackHost(settings.httpHost)) {
      findings.push(
        warn(
          `TT_HTTP_INSECURE=1: this bind is reachable off-box, and this server speaks ` +
            'plaintext http — TT_HTTP_TOKEN is only as private as whatever fronts it',
          'Terminate TLS in front of the server, or bind TT_HTTP_HOST to 127.0.0.1.',
        ),
      );
      if (settings.httpAllowedHosts === undefined) {
        findings.push(
          warn(
            'TT_HTTP_ALLOWED_HOSTS is unset: past loopback the Host/Origin check ' +
              'cannot stop DNS rebinding, so TT_HTTP_TOKEN is the only layer left',
            'Set TT_HTTP_ALLOWED_HOSTS to the host names clients use to reach this server.',
          ),
        );
      }
    }
    return await Promise.resolve(findings);
  },
};

/**
 * `npx tiktok-mcp-ai` re-runs a *cached* copy, and `npm cache clean` does not
 * touch that cache — so an operator can spend an afternoon on a bug the
 * published version fixed weeks ago (devops-deep-review § 5.3). Doctor cannot
 * know which version the cache holds without going online, so it reports the
 * situation rather than a verdict: a `warn`, because the install works today and
 * has quietly stopped tracking releases.
 *
 * The match is on a path *segment*, not a substring: a project directory named
 * `my_npx_tools` is nobody's npx cache.
 */
export const installCheck: Check = {
  id: 'install',
  title: 'install',
  run: async (ctx) => {
    const segments = ctx.modulePath.split(/[/\\]+/);
    if (!segments.includes('_npx')) {
      // An `ok` row rather than silence: silence in this file means a check with
      // no subject (no env file, so no permissions row), and "where is this
      // running from" is the first thing a stale-install report has to answer.
      return await Promise.resolve([ok('not running from the npx cache')]);
    }
    // Spelled out per platform because the paths are not derivable from each
    // other and `npm cache clean --force` leaves both untouched.
    const clear =
      ctx.platform === 'win32'
        ? 'rd /s /q "%LOCALAPPDATA%\\npm-cache\\_npx"'
        : 'rm -rf ~/.npm/_npx';
    return await Promise.resolve([
      warn(
        'running from the npx cache — npx keeps its own copy of this package and ' +
          'will not fetch a newer release while that copy is there',
        `Clear it before reporting a bug: ${clear} — then re-run with ` +
          `npx ${CLI_NAME}@latest.`,
      ),
    ]);
  },
};
