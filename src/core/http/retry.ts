import type { Clock } from '../clock.js';
import { TikTokError, isTikTokError } from '../errors.js';
import type { RetryClass } from '../http.js';
import type { Logger } from '../log.js';

/** Backoff is `min(500·2^n, 8000) + jitter` (ARCHITECTURE § 6, CC-B3). */
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 8_000;

/** Fraction of the backoff base added as jitter, drawn from the `random` seam. */
const BACKOFF_JITTER_FRACTION = 0.25;

/** `Retry-After` is honored but capped at `min(30 s, remaining budget)` (CC-B3). */
export const RETRY_AFTER_MAX_MS = 30_000;

/**
 * Longest single `sleep` used to serve a wait. Waits are loops of bounded
 * sleeps with the deadline re-derived from `now()` on every wake (CC-H1), so
 * this only bounds how long the process can stay unaware that the wall clock
 * jumped.
 */
const SLEEP_SLICE_MS = 1_000;

// ---------------------------------------------------------------------------
// waiting (CC-B3, CC-H1)
// ---------------------------------------------------------------------------

/**
 * Sleep until a wall-clock deadline, re-deriving the remaining time from
 * `clock.now()` after every bounded slice (CC-H1). If the process was suspended
 * across the wait, the first wake sees the deadline already passed and returns
 * at once instead of sleeping the nominal amount again.
 */
export async function sleepUntil(
  clock: Clock,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<void> {
  for (;;) {
    const remaining = deadlineMs - clock.now();
    if (remaining <= 0) return;
    await clock.sleep(Math.min(remaining, SLEEP_SLICE_MS), signal);
  }
}

const WEEKDAYS = 'Mon|Tue|Wed|Thu|Fri|Sat|Sun';
const LONG_WEEKDAYS = 'Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday';
const MONTH_NAMES: readonly string[] =
  'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const MONTHS = MONTH_NAMES.join('|');
const TIME_OF_DAY = '(\\d{2}:\\d{2}:\\d{2})';
// RFC 9110 §5.6.7 HTTP-date forms: case-sensitive, and always GMT.
const IMF_FIXDATE = new RegExp(
  `^(${WEEKDAYS}), (\\d{2}) (${MONTHS}) (\\d{4}) ${TIME_OF_DAY} GMT$`,
);
const RFC850_DATE = new RegExp(
  `^(${LONG_WEEKDAYS}), (\\d{2})-(${MONTHS})-(\\d{2}) ${TIME_OF_DAY} GMT$`,
);
const ASCTIME_DATE = new RegExp(
  `^(${WEEKDAYS}) (${MONTHS}) (\\d{2}| \\d) ${TIME_OF_DAY} (\\d{4})$`,
);

function group(match: RegExpExecArray, index: number): string {
  return match[index] ?? '';
}

// RFC 9110 §5.6.7: a two-digit year that would be more than 50 years in the future
// denotes the most recent past year with the same last two digits.
function expandTwoDigitYear(yy: number, nowMs: number): number {
  const nowYear = new Date(nowMs).getUTCFullYear();
  let year = nowYear - (nowYear % 100) + yy + 100;
  while (year > nowYear + 50) year -= 100;
  return year;
}

/**
 * Strict HTTP-date parse: never `Date.parse` and never the local timezone. Obsolete
 * forms are normalised to IMF-fixdate, and the instant must render back to exactly that
 * text, which rejects impossible dates and times (31 Apr, 24:00:00) or a wrong weekday.
 */
function parseHttpDateMs(raw: string, nowMs: number): number | undefined {
  let weekday: string;
  let day: string;
  let month: string;
  let year: number;
  let time: string;
  const imf = IMF_FIXDATE.exec(raw);
  const rfc850 = RFC850_DATE.exec(raw);
  const asctime = ASCTIME_DATE.exec(raw);
  if (imf !== null) {
    weekday = group(imf, 1);
    day = group(imf, 2);
    month = group(imf, 3);
    year = Number(group(imf, 4));
    time = group(imf, 5);
  } else if (rfc850 !== null) {
    weekday = group(rfc850, 1).slice(0, 3);
    day = group(rfc850, 2);
    month = group(rfc850, 3);
    year = expandTwoDigitYear(Number(group(rfc850, 4)), nowMs);
    time = group(rfc850, 5);
  } else if (asctime !== null) {
    weekday = group(asctime, 1);
    month = group(asctime, 2);
    day = group(asctime, 3).replace(' ', '0');
    time = group(asctime, 4);
    year = Number(group(asctime, 5));
  } else {
    return undefined;
  }
  const at = new Date(0);
  at.setUTCFullYear(year, MONTH_NAMES.indexOf(month), Number(day));
  at.setUTCHours(
    Number(time.slice(0, 2)),
    Number(time.slice(3, 5)),
    Number(time.slice(6, 8)),
  );
  if (rfc850 !== null) {
    // RFC 9110 §5.6.7 compares the whole timestamp, not just the year.
    const limit = new Date(nowMs);
    limit.setUTCFullYear(limit.getUTCFullYear() + 50);
    if (at.getTime() > limit.getTime()) {
      year -= 100;
      at.setUTCFullYear(year, MONTH_NAMES.indexOf(month), Number(day));
    }
  }
  const yyyy = String(year).padStart(4, '0');
  const imfText = `${weekday}, ${day} ${month} ${yyyy} ${time} GMT`;
  if (Number.isNaN(at.getTime()) || at.toUTCString() !== imfText) return undefined;
  return at.getTime();
}

/**
 * CC-B3: `Retry-After` in both documented forms — delay-seconds and HTTP-date.
 * Anything else (empty, negative, fractional, a bare token, a malformed or impossible
 * HTTP-date, or a delay whose target instant lies outside the JS Date range) yields
 * `undefined` so the caller falls back to exponential backoff; the result is never `NaN`.
 */
export function parseRetryAfterMs(
  header: string | null,
  nowMs: number,
): number | undefined {
  if (header === null) return undefined;
  const raw = header.trim();
  if (raw === '') return undefined;
  if (/^\d+$/.test(raw)) {
    const ms = Number(raw) * 1000;
    // Reject a delay that overflows to Infinity or whose target lies past the Date range: the
    // rate-limit hint renders `new Date(now + waitMs).toISOString()`, which would throw.
    if (Number.isNaN(new Date(nowMs + ms).getTime())) return undefined;
    return ms;
  }
  const at = parseHttpDateMs(raw, nowMs);
  if (at === undefined) return undefined;
  const delta = at - nowMs;
  return delta > 0 ? delta : 0;
}

/**
 * `min(500·2^n, 8000) + jitter`, or the (capped) `Retry-After` when the server
 * sent one. Both forms are clamped to `min(30 s, remaining budget)` — CC-B3.
 */
export function waitForAttempt(opts: {
  attempt: number;
  retryAfterMs: number | undefined;
  remainingBudgetMs: number;
  random: () => number;
}): number {
  const ceiling = Math.max(0, Math.min(RETRY_AFTER_MAX_MS, opts.remainingBudgetMs));
  if (opts.retryAfterMs !== undefined) return Math.min(opts.retryAfterMs, ceiling);
  const base = Math.min(BACKOFF_BASE_MS * 2 ** (opts.attempt - 1), BACKOFF_MAX_MS);
  const jitter = Math.floor(base * BACKOFF_JITTER_FRACTION * opts.random());
  return Math.min(base + jitter, ceiling);
}

/** Carry a parsed retry time through a single-use stream PUT, never the raw header. */
export class ChunkServerError extends TikTokError {
  readonly retryAtMs: number | undefined;

  constructor(message: string, retryAtMs: number | undefined) {
    super({
      kind: 'network',
      code: 'upstream_error',
      message,
      retryable: true,
      remediation:
        'The identical byte range may be re-sent; the upload URL stays valid for about an hour after init.',
    });
    this.retryAtMs = retryAtMs;
  }
}

/** A file-backed retry reconstructs the stream outside the HTTP retry loop. */
export function chunkRetryWait(
  error: TikTokError,
  opts: { attempt: number; nowMs: number; deadlineMs: number; random: () => number },
): number {
  const at = error instanceof ChunkServerError ? error.retryAtMs : undefined;
  return waitForAttempt({
    attempt: opts.attempt,
    retryAfterMs: at === undefined ? undefined : Math.max(0, at - opts.nowMs),
    remainingBudgetMs: opts.deadlineMs - opts.nowMs,
    random: opts.random,
  });
}

// ---------------------------------------------------------------------------
// retry engine
// ---------------------------------------------------------------------------

export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly error: TikTokError;
      readonly retryable: boolean;
      readonly retryAfterMs: number | undefined;
      readonly status?: number;
    };

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * Turn a *thrown* attempt failure into a ladder outcome. Everything that never
 * produced an HTTP response — a blocked DNS answer, a timeout, a socket error —
 * arrives as a throw rather than a status, and the retry classes are defined
 * over those too (a `read` retries a transport failure, an `init` does not), so
 * they have to reach `withRetries` as outcomes instead of unwinding past it.
 * `retryable` is taken from the error, which is where the class decision was
 * already made. A caller abort is not an outcome and is rethrown verbatim.
 */
export function outcomeFromThrow<T>(error: unknown): Outcome<T> {
  if (!isTikTokError(error)) throw error;
  return { ok: false, error, retryable: error.retryable, retryAfterMs: undefined };
}

/**
 * The shared attempt loop. `attempt` runs one try; a failed outcome is retried
 * only while the class allows it, the attempt budget is unspent, and the
 * wall-clock budget still has room. Every wait goes through `sleepUntil`, so a
 * caller abort during a backoff surfaces as that abort.
 *
 * The ladder is a `while` over a failed outcome: each round either throws the
 * last error or waits and tries again, and the first success is both the loop's
 * exit condition and the function's value.
 */
export async function withRetries<T>(
  opts: {
    attempts: number;
    retryClass: RetryClass;
    clock: Clock;
    logger: Logger;
    random: () => number;
    budgetDeadlineMs: number;
    signal?: AbortSignal;
    fields: Record<string, unknown>;
  },
  attempt: (attemptNo: number) => Promise<Outcome<T>>,
): Promise<T> {
  let attemptNo = 1;
  let outcome = await attempt(attemptNo);
  while (!outcome.ok) {
    const lastAttempt = attemptNo >= opts.attempts;
    const remainingBudgetMs = opts.budgetDeadlineMs - opts.clock.now();
    if (!outcome.retryable || lastAttempt || remainingBudgetMs <= 0) {
      opts.logger.warn('tiktok request failed', {
        ...opts.fields,
        attempt: attemptNo,
        attempts: opts.attempts,
        retry_class: opts.retryClass,
        code: outcome.error.code,
        retryable: outcome.error.retryable,
        ...(outcome.status === undefined ? {} : { status: outcome.status }),
      });
      throw outcome.error;
    }

    const waitMs = waitForAttempt({
      attempt: attemptNo,
      retryAfterMs: outcome.retryAfterMs,
      remainingBudgetMs,
      random: opts.random,
    });
    opts.logger.warn('tiktok request retry', {
      ...opts.fields,
      attempt: attemptNo,
      attempts: opts.attempts,
      retry_class: opts.retryClass,
      code: outcome.error.code,
      retry_after_s: Math.ceil(waitMs / 1000),
      retry_at: new Date(opts.clock.now() + waitMs).toISOString(),
      ...(outcome.status === undefined ? {} : { status: outcome.status }),
    });
    await sleepUntil(opts.clock, opts.clock.now() + waitMs, opts.signal);
    attemptNo += 1;
    outcome = await attempt(attemptNo);
  }
  return outcome.value;
}
