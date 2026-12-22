import { planJournal, planWebhooks } from './purge-logs.js';
import { systemClock } from '../core/clock.js';
import { DEFAULT_STALE_MS } from '../core/env-lock.js';
import { loadSettings } from '../core/settings.js';
import {
  inspectLock,
  type StaleLock,
  applyChanges,
  readLocal,
  type Change,
  type LocalFile,
} from './purge-files.js';
import {
  CONFIG_SCHEMA_VERSION,
  envKeyFor,
  listProfiles,
  normalizeProfileName,
  overlayEnvFile,
  readEnvFile,
  resolveEnvFilePath,
} from '../core/config.js';
import { resolveJournalPath } from '../mcp/journal.js';
import { parseSchedule, resolveSchedulePath } from '../mcp/schedule.js';
import { resolveWebhookLogPath } from '../mcp/webhook.js';
import {
  CLI_NAME,
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_USAGE,
  cliIo,
  type CliDeps,
} from './index.js';

const HELP = `Usage: ${CLI_NAME} purge (--dry-run | --apply) (--profile NAME | --all)
Preview with --dry-run. Stop the server and scheduled jobs before --apply.
Local cleanup deletes credentials and history. It cannot revoke access on TikTok.
`;

const fields = [
  'accessToken',
  'refreshToken',
  'accessExpiresAt',
  'refreshExpiresAt',
  'openId',
  'scopes',
] as const;

function scope(args: readonly string[]) {
  const mode = args[0] === '--dry-run' || args[0] === '--apply' ? args[0] : args.at(-1);
  if (mode !== '--dry-run' && mode !== '--apply') throw new Error();
  const rest = args[0] === mode ? args.slice(1) : args.slice(0, -1);
  const apply = mode === '--apply';
  if (rest.length === 1 && rest[0] === '--all') return { apply, profile: undefined };
  if (rest.length === 2 && rest[0] === '--profile' && rest[1] !== undefined)
    return { apply, profile: normalizeProfileName(rest[1]) };
  throw new Error();
}

async function preview(envFile: string, profile: string | undefined, deps: CliDeps) {
  const journal = resolveJournalPath({ envFile });
  const webhook = resolveWebhookLogPath(envFile);
  const schedule = resolveSchedulePath({ envFile });
  const paths = [envFile, schedule, journal, journal + '.1', webhook, webhook + '.1'];
  const locks = [envFile, schedule, journal];
  const reserved = [...paths, ...locks.map((path) => path + '.lock')];
  if (new Set(reserved.map((path) => path.toLowerCase())).size !== reserved.length)
    throw new Error();
  const files = await Promise.all([
    readLocal(envFile, 'credential file'),
    readLocal(schedule, 'schedule.json'),
    readLocal(journal, 'journal.ndjson'),
    readLocal(journal + '.1', 'journal.ndjson.1'),
    readLocal(webhook, 'webhooks.ndjson'),
    readLocal(webhook + '.1', 'webhooks.ndjson.1'),
  ]);
  const [credentials, queue, active, older, eventsActive, eventsOlder] = files;
  const changes: Change[] = [];
  function change(file: LocalFile, replacement: string) {
    if (file.text !== undefined && file.text !== replacement)
      changes.push({ file, replacement });
  }

  const config = await readEnvFile(envFile);
  const original = config.lines.map((line) => line.text + line.eol).join('');
  if (config.schema > CONFIG_SCHEMA_VERSION || original !== (credentials.text ?? ''))
    throw new Error();
  // The schedule and journal use the default. Never shorten the default
  // for credential cleanup, even when a writer is configured more aggressively.
  const env = overlayEnvFile(deps.env ?? process.env, config, deps.platform);
  const timers = loadSettings({
    TT_ENV_LOCK_STALE_MS: env['TT_ENV_LOCK_STALE_MS'],
    TT_ENV_LOCK_HEARTBEAT_MS: env['TT_ENV_LOCK_HEARTBEAT_MS'],
  });
  const stale = new Map<string, StaleLock>();
  let busy = 0;
  for (const file of [credentials, queue, active]) {
    const age =
      file === credentials
        ? Math.max(DEFAULT_STALE_MS, timers.envLockStaleMs)
        : DEFAULT_STALE_MS;
    const lock = await inspectLock(file.path, file.label, systemClock.now(), age);
    if (lock === 'busy') busy++;
    else if (lock) stale.set(file.path, lock);
  }
  const profiles = profile === undefined ? listProfiles(config, {}) : [profile];
  const keys = new Set(
    profiles.flatMap((name) => fields.map((field) => envKeyFor(name, field))),
  );
  const keep = config.lines.filter(
    ({ key }) => key === undefined || !keys.has(key.toUpperCase()),
  );
  const assignments = config.lines.length - keep.length;

  const doc = queue.text === undefined ? undefined : parseSchedule(queue.text, schedule);
  const entries = doc?.entries ?? [];
  const running = entries.some((entry) => entry.status === 'running');
  const remaining = entries.filter(
    (entry) => profile !== undefined && normalizeProfileName(entry.profile) !== profile,
  );
  const scheduled = entries.length - remaining.length;
  // Remove queued work before credentials. Leave unrelated document fields intact.
  if (doc && (scheduled || profile === undefined)) {
    const empty =
      !remaining.length &&
      Object.keys(doc).every((key) => key === 'entries' || key === 'v');
    change(
      queue,
      empty ? '' : JSON.stringify({ ...doc, entries: remaining }, null, 2) + '\n',
    );
  }

  const log = planJournal(
    { active: active.text ?? '', rotated: older.text ?? '' },
    profile,
  );
  const events = planWebhooks(
    { active: eventsActive.text ?? '', rotated: eventsOlder.text ?? '' },
    profile,
  );
  const skipped = log.skipped + events.skipped;
  if (log.retained && events.retained) {
    // Remove newer outcomes before their older intents so a retry can still
    // attribute split records if an earlier replacement was interrupted.
    change(active, profile === undefined ? '' : log.retained.active);
    change(older, profile === undefined ? '' : log.retained.rotated);
    change(eventsActive, events.retained.active);
    change(eventsOlder, events.retained.rotated);
  }
  if (assignments) change(credentials, keep.map((line) => line.text + line.eol).join(''));
  return {
    files,
    changes,
    locks,
    skipped,
    running,
    stale,
    busy,
    text: [
      'Scope: ' + (profile === undefined ? 'all profiles' : 'one profile'),
      'Local credential assignments: ' + String(assignments),
      'Journal attempts: ' + String(log.attempts),
      'Schedule entries: ' + String(scheduled),
      'Distinct webhook events: ' + String(events.distinct),
      'Journal records: ' + String(log.selected),
      'Webhook deliveries: ' + String(events.selected),
      'Unattributed journal outcomes across both generations: ' + String(log.orphaned),
      'Unreadable log lines across both generations: ' + String(skipped),
      'Busy writer locks: ' + String(busy),
      'Stale writer locks: ' + String(stale.size),
      'Check environment overrides, backups and scheduler logs separately.',
      '',
    ].join('\n'),
  };
}

export async function runPurge(deps: CliDeps): Promise<number> {
  const args = deps.argv ?? [];
  const io = cliIo(deps);
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    io.out(HELP);
    return EXIT_OK;
  }
  let options: ReturnType<typeof scope>;
  try {
    options = scope(args);
  } catch {
    io.err(HELP);
    return EXIT_USAGE;
  }
  const done: string[] = [];
  try {
    const report = await preview(
      resolveEnvFilePath(deps.env, deps.platform),
      options.profile,
      deps,
    );
    if (!options.apply) io.out('Dry run. Nothing was deleted or revoked.\n');
    if (report.running)
      io.err('Stop the queue runner and resolve running jobs before cleanup.\n');
    const blocked =
      report.busy > 0 || (options.profile !== undefined && report.stale.size > 0);
    if (blocked)
      io.err('Cleanup blocked by writer locks. Only --all can reclaim stale locks.\n');
    if (report.skipped || report.running || blocked) {
      io.out(report.text);
      return EXIT_FAILURE;
    }
    if (options.apply) {
      await applyChanges(
        report.files,
        report.changes,
        report.locks,
        (msg) => done.push(msg),
        report.stale,
      );
      io.out(
        done.length ? done.join('\n') + '\n' : 'No matching local data to remove.\n',
      );
    }
    io.out(report.text);
    return EXIT_OK;
  } catch {
    if (done.length) io.out(done.join('\n') + '\n');
    io.err(
      done.length
        ? 'Cleanup stopped after the changes above. Preview again before retrying.\n'
        : 'Cannot safely process local data. Check file types, locks, permissions and record formats. Nothing was changed.\n',
    );
    return EXIT_FAILURE;
  }
}
