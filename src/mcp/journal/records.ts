import { redactText } from '../../core/redact.js';

/** The public record-shape version. Additive-only once the read tool ships. */
export const JOURNAL_VERSION = 1;

/** `title_excerpt` is a human hint in a log line, not the payload (§ 8.3). */
export const TITLE_EXCERPT_MAX = 48;

// records ---------------------------------------------------------------

/** Where the media came from — mirrors the publish tool's `source` argument. */
export type IntentSource = 'FILE_UPLOAD' | 'PULL_FROM_URL';

/** Persisted outcomes. `"unknown"` is deliberately absent — it is derived. */
export type OutcomeResult = 'ok' | 'error' | 'upload_failed' | 'send_ambiguous';

export interface IntentRecord {
  v: 1;
  type: 'intent';
  /** ULID: lexicographically sortable, so file order is time order. */
  attempt_id: string;
  /** ISO-8601 UTC. A persistence format only — comparisons are epoch ms (CC-H2). */
  ts: string;
  tool: string;
  profile: string;
  open_id: string;
  plan_id: string;
  payload_digest: string;
  title_excerpt: string;
  source: IntentSource;
  mode: string;
}

export interface OutcomeRecord {
  v: 1;
  type: 'outcome';
  attempt_id: string;
  ts: string;
  /**
   * A *known-unsent* network failure is `"error"` with
   * `error_code: "network_unsent"` (CC-B4), never `send_ambiguous` — the
   * difference is whether a human has to go and check.
   */
  result: OutcomeResult;
  publish_id?: string;
  error_code?: string;
  fail_reason?: string;
  /** Chunk index an upload aborted on, for `upload_failed`. */
  chunk?: number;
}

export interface HeaderRecord {
  v: 1;
  type: 'header';
  created_by: string;
}

export type JournalRecord = IntentRecord | OutcomeRecord | HeaderRecord;

/**
 * Collapse whitespace and cut to `TITLE_EXCERPT_MAX` *code points* — slicing
 * UTF-16 units would split a surrogate pair and put a lone half in the file.
 */
export function titleExcerpt(title: string): string {
  const flat = title.replace(/\s+/gu, ' ').trim();
  const chars = [...flat];
  if (chars.length <= TITLE_EXCERPT_MAX) return flat;
  return `${chars.slice(0, TITLE_EXCERPT_MAX - 1).join('')}…`;
}

// serialization ---------------------------------------------------------

/**
 * Fields are written in an explicit order rather than the caller's insertion
 * order, so the on-disk shape is stable no matter how the record was built.
 * String values go through `redactText` individually: `[REDACTED]` carries no
 * quotes, so scrubbing the serialized line would also be valid JSON, but
 * scrubbing values keeps the structure provably untouched. `undefined` fields
 * are dropped — an absent optional must not become `null`.
 */
function serialize(fields: Record<string, unknown>): string {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    out[key] = typeof value === 'string' ? redactText(value) : value;
  }
  return `${JSON.stringify(out)}\n`;
}

export function headerLine(createdBy: string): string {
  return serialize({ v: JOURNAL_VERSION, type: 'header', created_by: createdBy });
}

export function intentLine(rec: IntentRecord): string {
  return serialize({
    v: JOURNAL_VERSION,
    type: 'intent',
    attempt_id: rec.attempt_id,
    ts: rec.ts,
    tool: rec.tool,
    profile: rec.profile,
    open_id: rec.open_id,
    plan_id: rec.plan_id,
    payload_digest: rec.payload_digest,
    title_excerpt: titleExcerpt(rec.title_excerpt),
    source: rec.source,
    mode: rec.mode,
  });
}

export function outcomeLine(rec: OutcomeRecord): string {
  return serialize({
    v: JOURNAL_VERSION,
    type: 'outcome',
    attempt_id: rec.attempt_id,
    ts: rec.ts,
    result: rec.result,
    publish_id: rec.publish_id,
    error_code: rec.error_code,
    fail_reason: rec.fail_reason,
    chunk: rec.chunk,
  });
}

// parsing ---------------------------------------------------------------

function stringField(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === 'string' ? value : undefined;
}

function asIntent(source: Record<string, unknown>): IntentRecord | undefined {
  const attemptId = stringField(source, 'attempt_id');
  const ts = stringField(source, 'ts');
  const tool = stringField(source, 'tool');
  const profile = stringField(source, 'profile');
  const openId = stringField(source, 'open_id');
  const planId = stringField(source, 'plan_id');
  const digest = stringField(source, 'payload_digest');
  const excerpt = stringField(source, 'title_excerpt');
  const src = stringField(source, 'source');
  const mode = stringField(source, 'mode');
  if (
    attemptId === undefined ||
    ts === undefined ||
    tool === undefined ||
    profile === undefined ||
    openId === undefined ||
    planId === undefined ||
    digest === undefined ||
    excerpt === undefined ||
    mode === undefined ||
    (src !== 'FILE_UPLOAD' && src !== 'PULL_FROM_URL')
  )
    return undefined;
  return {
    v: JOURNAL_VERSION,
    type: 'intent',
    attempt_id: attemptId,
    ts,
    tool,
    profile,
    open_id: openId,
    plan_id: planId,
    payload_digest: digest,
    title_excerpt: excerpt,
    source: src,
    mode,
  };
}

const OUTCOME_RESULTS: ReadonlySet<string> = new Set([
  'ok',
  'error',
  'upload_failed',
  'send_ambiguous',
]);

function asOutcome(source: Record<string, unknown>): OutcomeRecord | undefined {
  const attemptId = stringField(source, 'attempt_id');
  const ts = stringField(source, 'ts');
  const result = stringField(source, 'result');
  if (attemptId === undefined || ts === undefined || result === undefined)
    return undefined;
  if (!OUTCOME_RESULTS.has(result)) return undefined;

  const out: OutcomeRecord = {
    v: JOURNAL_VERSION,
    type: 'outcome',
    attempt_id: attemptId,
    ts,
    result: result as OutcomeResult,
  };
  const publishId = stringField(source, 'publish_id');
  if (publishId !== undefined) out.publish_id = publishId;
  const errorCode = stringField(source, 'error_code');
  if (errorCode !== undefined) out.error_code = errorCode;
  const failReason = stringField(source, 'fail_reason');
  if (failReason !== undefined) out.fail_reason = failReason;
  const chunk = source['chunk'];
  if (typeof chunk === 'number') out.chunk = chunk;
  return out;
}

/**
 * One line to a record, or `undefined` for anything this reader must ignore:
 * a torn tail, a future `v`, or a record missing a field the contract makes
 * required. Every `undefined` is counted, never silently dropped — a reader
 * that hides lines is worse than one that admits it skipped them.
 */
function asRecord(value: unknown): JournalRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return undefined;
  const source = value as Record<string, unknown>;
  if (source['v'] !== JOURNAL_VERSION) return undefined;
  switch (source['type']) {
    case 'header': {
      const createdBy = stringField(source, 'created_by');
      return createdBy === undefined
        ? undefined
        : { v: JOURNAL_VERSION, type: 'header', created_by: createdBy };
    }
    case 'intent':
      return asIntent(source);
    case 'outcome':
      return asOutcome(source);
    default:
      return undefined;
  }
}

interface ParsedLines {
  records: JournalRecord[];
  skipped: number;
}

export function parseLines(text: string): ParsedLines {
  const records: JournalRecord[] = [];
  let skipped = 0;
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      skipped += 1;
      continue;
    }
    const record = asRecord(parsed);
    if (record === undefined) {
      skipped += 1;
      continue;
    }
    records.push(record);
  }
  return { records, skipped };
}
