/** Where the media came from — mirrors the publish tool's `source` argument. */
export type IntentSource = 'FILE_UPLOAD' | 'PULL_FROM_URL';

/** Persisted outcomes. `"unknown"` is deliberately absent — it is derived. */
const OUTCOME_RESULTS = ['ok', 'error', 'upload_failed', 'send_ambiguous'] as const;
export type OutcomeResult = (typeof OUTCOME_RESULTS)[number];

/** Accept only persisted outcomes when parsing a journal line. */
export function isOutcomeResult(value: string): value is OutcomeResult {
  return OUTCOME_RESULTS.some((result) => result === value);
}

/** Read-side vocabulary: the persisted four plus the derived `"unknown"`. */
export type FoldedOutcome = OutcomeResult | 'unknown';

/** One intent folded together with its outcome, if the outcome exists. */
export interface JournalAttempt {
  attempt_id: string;
  ts: string;
  tool: string;
  profile: string;
  open_id: string;
  plan_id: string;
  payload_digest: string;
  title_excerpt: string;
  source: IntentSource;
  mode: string;
  outcome: FoldedOutcome;
  /** When the outcome landed; absent for a derived `"unknown"`. */
  outcome_ts?: string;
  publish_id?: string;
  error_code?: string;
  fail_reason?: string;
  chunk?: number;
}

/** One journal's folded attempts and the signature they were read under. */
export interface FoldedEntry {
  readonly signature: string;
  readonly attempts: readonly JournalAttempt[];
}
