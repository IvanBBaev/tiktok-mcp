import { EXIT_FAILURE, EXIT_OK } from '../index.js';
import { type Severity, type Finding, type Check, unit } from './shared.js';

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------

/** All four labels are the same width, so the text column lines up. */
const LABEL: Readonly<Record<Severity, string>> = Object.freeze({
  ok: '[ ok ]',
  info: '[info]',
  warn: '[warn]',
  fail: '[FAIL]',
});

/** The indent that puts a remediation arrow under the text column. */
const INDENT = ' '.repeat(LABEL.ok.length + 1);

export function renderFinding(check: Check, found: Finding): string {
  const head = `${LABEL[found.severity]} ${check.title}: ${found.text}\n`;
  return found.remediation === undefined
    ? head
    : `${head}${INDENT}→ ${found.remediation}\n`;
}

export type Tally = Record<Severity, number>;

export function renderSummary(tally: Tally): string {
  return (
    `${unit(tally.ok, 'check passed', 'checks passed')}, ` +
    `${String(tally.info)} informational, ` +
    `${unit(tally.warn, 'warning', 'warnings')}, ` +
    `${unit(tally.fail, 'failure', 'failures')}\n`
  );
}

// ---------------------------------------------------------------------------
// the --json report
// ---------------------------------------------------------------------------

/** One check's contribution to a {@link DoctorReport}. */
export interface DoctorReportCheck {
  /** The stable {@link Check.id} — what a consumer keys on. */
  readonly id: string;
  readonly title: string;
  /** Empty when the check had nothing to report (see {@link DoctorReport}). */
  readonly findings: readonly Finding[];
}

/**
 * The document `--json` prints — the same report the rows carry, in one object:
 *
 * ```json
 * {
 *   "schema": "tiktok-mcp-ai/doctor-report",
 *   "version": 1,
 *   "profile": "DEFAULT",
 *   "offline": true,
 *   "checks": [
 *     {
 *       "id": "env-file",
 *       "title": "env file",
 *       "findings": [
 *         { "severity": "warn", "text": "…", "remediation": "…" }
 *       ]
 *     }
 *   ],
 *   "tally": { "ok": 12, "info": 2, "warn": 1, "fail": 0 },
 *   "exit_code": 0
 * }
 * ```
 *
 * `checks` is in {@link DOCTOR_CHECKS} order and holds an entry for every check
 * that ran, including the ones that answered with no finding — so "the check had
 * nothing to say" stays distinguishable from "the check never ran". `severity`
 * is a {@link Severity}; `remediation` appears only when the finding carries one.
 *
 * `version` rises when a field changes meaning or disappears. A *new* field is
 * not a version bump, so a consumer must ignore what it does not recognize.
 *
 * Every run that reaches stdout prints exactly one of these and nothing else —
 * including the run whose configuration was unreadable, which reports the reason
 * as the single finding of a synthetic `configuration` check, so a consumer never
 * has to read an empty stdout to learn what happened. The two exceptions are a
 * usage error (stderr, exit 2) and `--help`, which still prints the usage text.
 *
 * Nothing in here is timed or hashed *against the run*: no start time, no
 * duration, no ordering by wall clock. Two runs of one configuration on one
 * clock produce byte-identical documents.
 *
 * The document is not independent of the clock, though, and CI should not be
 * told that it is: the rows that exist to warn about time say how much time is
 * left (`expires in 21 days`, CC-A5) or how long something has been held (a
 * stale env lock, CC-F5). A profile doctor is happy with carries none of those
 * rows and diffs clean indefinitely; a profile doctor is warning about diffs
 * clean only against a run of the same age — which is the warning doing its job,
 * not a defect in the schema.
 */
export interface DoctorReport {
  readonly schema: 'tiktok-mcp-ai/doctor-report';
  readonly version: 1;
  /** The profile reported on; `null` when the run never resolved one. */
  readonly profile: string | null;
  readonly offline: boolean;
  readonly checks: readonly DoctorReportCheck[];
  readonly tally: Tally;
  /** The process exit code this document belongs to. */
  readonly exit_code: number;
}

/** The single place a tally becomes an exit code, so the two cannot disagree. */
export function exitCodeFor(tally: Tally): number {
  return tally.fail > 0 ? EXIT_FAILURE : EXIT_OK;
}

export function doctorReport(
  profile: string | null,
  offline: boolean,
  checks: readonly DoctorReportCheck[],
  tally: Tally,
): DoctorReport {
  return {
    schema: 'tiktok-mcp-ai/doctor-report',
    version: 1,
    profile,
    offline,
    checks,
    tally,
    exit_code: exitCodeFor(tally),
  };
}

/**
 * Indented, because the first reader of a `--json` run is a human checking what
 * the flag prints; every parser is indifferent. The trailing newline is for the
 * same reason — a shell prompt should not land on the closing brace.
 */
export function renderJsonReport(report: DoctorReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
