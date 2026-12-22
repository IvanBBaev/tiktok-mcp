import { isUtf8 } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { normalizeProfileName } from '../core/config.js';
import { asJournalRecord } from '../mcp/journal/records.js';
import { isWebhookRecord } from '../mcp/webhook.js';

interface Generations {
  rotated: string;
  active: string;
}

async function generation(path: string): Promise<string> {
  try {
    const bytes = await readFile(path);
    if (!isUtf8(bytes)) throw new Error('Invalid log encoding');
    return bytes.toString('utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

export async function readGenerations(path: string): Promise<Generations> {
  return { rotated: await generation(path + '.1'), active: await generation(path) };
}

/** Keep original line endings, unknown fields and unterminated tails intact. */
function select<T>(
  files: Generations,
  parse: (value: unknown) => T | undefined,
  matches: (record: T) => boolean,
) {
  let skipped = 0;
  let selected = 0;
  function decode(line: string) {
    if (!line.trim()) return { line };
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      skipped++;
      return { line };
    }
    const record = parse(value);
    if (record === undefined) skipped++;
    return { line, record };
  }
  // Index both generations before matching outcomes to their intents.
  const rotated = files.rotated.split(/(?<=\n)/u).map(decode);
  const active = files.active.split(/(?<=\n)/u).map(decode);
  function filter(rows: typeof active) {
    const kept: string[] = [];
    for (const { line, record } of rows) {
      if (record !== undefined && matches(record)) selected++;
      else kept.push(line);
    }
    return kept.join('');
  }
  const retained = { rotated: filter(rotated), active: filter(active) };
  // An incomplete preview is useful for diagnostics but cannot authorize a rewrite.
  return { retained: skipped === 0 ? retained : undefined, skipped, selected };
}

export function planJournal(files: Generations, profile?: string) {
  const target = profile === undefined ? undefined : normalizeProfileName(profile);
  const owners = new Map<string, string>();
  function index(value: unknown) {
    const record = asJournalRecord(value);
    if (record?.type === 'intent') {
      if (!record.attempt_id || owners.has(record.attempt_id))
        throw new Error('Ambiguous journal attempt');
      owners.set(record.attempt_id, normalizeProfileName(record.profile));
    }
    return record;
  }
  let orphaned = 0;
  let attempts = 0;
  const result = select(files, index, (record) => {
    if (record.type === 'header') return false;
    const owner = owners.get(record.attempt_id);
    if (owner === undefined) orphaned++;
    if (target !== undefined && owner !== target) return false;
    if (record.type === 'intent') attempts++;
    return true;
  });
  return { ...result, orphaned, attempts };
}

export function planWebhooks(files: Generations, profile?: string) {
  const target = profile === undefined ? undefined : normalizeProfileName(profile);
  const distinct = new Set<string>();
  const result = select(
    files,
    (value) => (isWebhookRecord(value) ? value : undefined),
    (event) => {
      const owner =
        event.profile === undefined ? undefined : normalizeProfileName(event.profile);
      if (target !== undefined && owner !== target) return false;
      distinct.add(event.digest);
      return true;
    },
  );
  return { ...result, distinct: distinct.size };
}
