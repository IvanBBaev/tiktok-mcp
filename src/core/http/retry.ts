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

/**
 * CC-B3: `Retry-After` in both documented forms — delay-seconds and HTTP-date.
 * Anything else (empty, negative, fractional, a bare token, or a delay whose target instant lies
 * outside the JS Date range) yields `undefined` so the caller falls back to exponential backoff;
 * the result is never `NaN`.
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
  // An HTTP-date always carries alphabetic month/weekday tokens; requiring them
  // keeps `Date.parse` away from inputs like "-5" whose parse is engine folklore.
  if (!/[a-z]{3}/i.test(raw)) return undefined;
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return undefined;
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
