import { lstat } from 'node:fs/promises';
import {
  canonicalProfileName,
  envKeyFor,
  listProfiles,
  normalizeProfileName,
  readEnvFile,
  resolveEnvFilePath,
} from '../core/config.js';
import { readMerged, resolveJournalPath } from '../mcp/journal.js';
import { readSchedule, resolveSchedulePath } from '../mcp/schedule.js';
import { readWebhookLog, resolveWebhookLogPath } from '../mcp/webhook.js';
import {
  CLI_NAME,
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_USAGE,
  cliIo,
  type CliDeps,
} from './index.js';

const HELP = `Usage: ${CLI_NAME} purge --dry-run (--profile NAME | --all)
Preview local records only. Nothing is deleted or revoked.
`;

const fields = [
  'accessToken',
  'refreshToken',
  'accessExpiresAt',
  'refreshExpiresAt',
  'openId',
  'scopes',
] as const;

function scope(args: readonly string[]): string | undefined {
  const rest =
    args[0] === '--dry-run'
      ? args.slice(1)
      : args.at(-1) === '--dry-run'
        ? args.slice(0, -1)
        : [];
  if (rest.length === 1 && rest[0] === '--all') return undefined;
  if (rest.length === 2 && rest[0] === '--profile' && rest[1] !== undefined)
    return normalizeProfileName(rest[1]);
  throw new Error();
}

async function checkPath(path: string): Promise<void> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function preview(envFile: string, profile: string | undefined) {
  const journal = resolveJournalPath({ envFile });
  const webhook = resolveWebhookLogPath(envFile);
  const paths = [
    envFile,
    resolveSchedulePath({ envFile }),
    journal,
    journal + '.1',
    webhook,
    webhook + '.1',
  ];
  if (new Set(paths).size !== paths.length) throw new Error();
  await Promise.all(paths.map(checkPath));

  const config = await readEnvFile(envFile);
  const profiles = profile === undefined ? listProfiles(config, {}) : [profile];
  const keys = new Set(
    profiles.flatMap((name) => fields.map((field) => envKeyFor(name, field))),
  );
  const assignments = config.lines.filter(
    ({ key }) => key !== undefined && keys.has(key.toUpperCase()),
  );
  const matches = (name?: string) =>
    profile === undefined ||
    (name !== undefined && canonicalProfileName(name) === profile);

  const log = await readMerged({ envFile });
  const owners = new Map<string, string>();
  for (const record of log.records) {
    if (record.type !== 'intent') continue;
    if (owners.has(record.attempt_id)) throw new Error();
    owners.set(record.attempt_id, normalizeProfileName(record.profile));
  }
  const orphaned = log.records.filter(
    (row) => row.type === 'outcome' && !owners.has(row.attempt_id),
  );
  const queue = await readSchedule({ envFile });
  const events = await readWebhookLog(webhook);
  const skipped = log.skippedLines + events.skippedLines;
  return {
    skipped,
    text: [
      'Dry run. Nothing was deleted or revoked.',
      'Scope: ' + (profile === undefined ? 'all profiles' : 'one profile'),
      'Local credential assignments: ' + String(assignments.length),
      'Journal attempts: ' + String([...owners.values()].filter(matches).length),
      'Schedule entries: ' +
        String(queue.filter((entry) => matches(entry.profile)).length),
      'Distinct webhook events: ' +
        String(events.records.filter((event) => matches(event.profile)).length),
      'Unattributed journal outcomes across both generations: ' + String(orphaned.length),
      'Unreadable log lines across both generations: ' + String(skipped),
      'Check environment overrides, backups, locks and scheduler logs separately.',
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
  let profile: string | undefined;
  try {
    profile = scope(args);
  } catch {
    io.err(HELP);
    return EXIT_USAGE;
  }
  try {
    const report = await preview(resolveEnvFilePath(deps.env, deps.platform), profile);
    io.out(report.text);
    return report.skipped === 0 ? EXIT_OK : EXIT_FAILURE;
  } catch {
    io.err(
      'Cannot safely preview local data. Check file types, permissions and record formats. Nothing was changed.\n',
    );
    return EXIT_FAILURE;
  }
}
