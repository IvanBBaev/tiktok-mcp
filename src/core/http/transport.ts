import type { HostConcurrency } from '../runtime-state.js';
import {
  type FailureContext,
  timeoutFailure,
  reconcileHint,
  transportFailure,
} from './errors.js';
import type { LookupAddress } from 'node:dns';
import { sleepUntil } from './retry.js';
import { pinnedAgent } from './dns.js';
import { TikTokError } from '../errors.js';

// ---------------------------------------------------------------------------
// transport
// ---------------------------------------------------------------------------

/**
 * Take one of `max` slots for `host`, waiting FIFO when all are taken; resolves
 * to the release function. A slot covers one *attempt* — never a whole call
 * with its backoff waits, and never a token refresh (`oauthRequest` takes no
 * slot) — so a request holding a slot never waits on another request, and a
 * full host cannot deadlock the refresh it needs. A caller abort while queued
 * rejects with the signal's reason and gives up the place in the queue. A
 * released slot is handed straight to the next waiter, so a newcomer cannot
 * overtake the queue.
 */
async function acquireHostSlot(
  host: string,
  { limit: max, slots: hostSlots }: HostConcurrency,
  signal: AbortSignal | undefined,
): Promise<() => void> {
  let slots = hostSlots.get(host);
  if (slots === undefined) {
    slots = { active: 0, waiters: [] };
    hostSlots.set(host, slots);
  }
  const entry = slots;
  const release = (): void => {
    const next = entry.waiters.shift();
    if (next !== undefined) {
      next();
      return;
    }
    entry.active -= 1;
    if (entry.active === 0) hostSlots.delete(host);
  };
  if (entry.active < max) {
    entry.active += 1;
    return release;
  }
  if (signal?.aborted === true) throw signal.reason;
  // Resolves with the signal that cancelled the wait, or undefined once granted.
  const abortedBy = await new Promise<AbortSignal | undefined>((resolve) => {
    let detach = (): void => {};
    const grant = (): void => {
      detach();
      resolve(undefined);
    };
    entry.waiters.push(grant);
    if (signal === undefined) return;
    const onAbort = (): void => {
      entry.waiters.splice(entry.waiters.indexOf(grant), 1);
      resolve(signal);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    detach = () => signal.removeEventListener('abort', onAbort);
  });
  if (abortedBy !== undefined) throw abortedBy.reason;
  return release;
}

/** In-flight attempts per host, for tests: `{}` when nothing is in flight. */
export function hostSlotsInUse(
  hostSlots: HostConcurrency['slots'],
): Record<string, number> {
  return Object.fromEntries([...hostSlots].map(([host, s]) => [host, s.active]));
}

export interface RawResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly bodyText: string;
}

/**
 * Everything this module ever sends: a JSON/form string, or an upload chunk as
 * bytes or a stream. Spelled out rather than borrowing the DOM's `BodyInit`,
 * which is not a global under `lib: ES2023` + `@types/node` — and a narrower
 * type is the point anyway, since nothing here may send a `FormData` or a
 * `Blob`.
 */
type RequestBody = string | Uint8Array | ReadableStream<Uint8Array>;

export interface RequestSpec {
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: RequestBody;
  readonly duplex?: 'half';
}

/**
 * One attempt: compose `timeoutMs` with the caller's `signal`, run `fetch` with
 * `redirect: "error"` (CC-B6), and read the body inside the same window.
 *
 * The timeout is a `Clock` deadline, not `AbortSignal.timeout`, so it is
 * mock-drivable and honors CC-H1. Whichever of the two abort sources fires
 * first is the one reported: a caller abort propagates verbatim (its own
 * `AbortError`), a timeout becomes an actionable `TikTokError`. The timeout
 * waiter is always cancelled before returning, so no timer outlives the call.
 */
export async function performRequest(
  target: URL,
  spec: RequestSpec,
  ctx: FailureContext & { signal?: AbortSignal; concurrency?: HostConcurrency },
  pin: readonly LookupAddress[] | undefined,
): Promise<RawResponse> {
  if (ctx.concurrency === undefined) return await sendOnce(target, spec, ctx, pin);
  // The queue wait is outside the attempt's timeout window: a slot not yet
  // granted is not a slow server.
  const release = await acquireHostSlot(target.hostname, ctx.concurrency, ctx.signal);
  try {
    return await sendOnce(target, spec, ctx, pin);
  } finally {
    release();
  }
}

export const OEMBED_MAX_BYTES = 64 * 1024;
const RESPONSE_MAX_BYTES = 4 * 1024 * 1024;

class ResponseTooLarge extends Error {}

/** Count decompressed bytes, independent of Content-Length and chunk boundaries. */
async function readBoundedBody(response: Response, cap: number): Promise<string> {
  const body: ReadableStream<Uint8Array> | null = response.body;
  if (body === null) return '';
  const reader = body.getReader();
  // Grow only as needed. Retaining individual chunks would let tiny fragments
  // consume unbounded bookkeeping space relative to the byte budget.
  let buffer = Buffer.alloc(0);
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return new TextDecoder().decode(buffer.subarray(0, length));
      const next = length + chunk.value.byteLength;
      if (next > cap) {
        // Cancellation may settle later or reject. Neither should mask the limit.
        void reader.cancel().catch(() => undefined);
        throw new ResponseTooLarge();
      }
      if (next > buffer.length) {
        const grown = Buffer.alloc(
          Math.min(cap, Math.max(next, buffer.length * 2, 4096)),
        );
        buffer.copy(grown, 0, 0, length);
        buffer = grown;
      }
      buffer.set(chunk.value, length);
      length = next;
    }
  } finally {
    reader.releaseLock();
  }
}

async function sendOnce(
  target: URL,
  spec: RequestSpec,
  ctx: FailureContext & { signal?: AbortSignal },
  pin: readonly LookupAddress[] | undefined,
): Promise<RawResponse> {
  const cap = ctx.oembed === true ? OEMBED_MAX_BYTES : RESPONSE_MAX_BYTES;
  const callerSignal = ctx.signal;
  if (callerSignal?.aborted === true) throw callerSignal.reason;

  const controller = new AbortController();
  let firstCause: 'timeout' | 'caller' | undefined;
  let abortReason: unknown;

  const detachCallerAbort = ((): (() => void) => {
    if (callerSignal === undefined) return () => undefined;
    const onAbort = (): void => {
      firstCause ??= 'caller';
      abortReason = callerSignal.reason;
      controller.abort(callerSignal.reason);
    };
    callerSignal.addEventListener('abort', onAbort, { once: true });
    return () => {
      callerSignal.removeEventListener('abort', onAbort);
    };
  })();

  const stopTimer = new AbortController();
  const timer = sleepUntil(
    ctx.clock,
    ctx.clock.now() + ctx.timeoutMs,
    stopTimer.signal,
  ).then(
    () => {
      firstCause ??= 'timeout';
      controller.abort(new Error('tiktok-mcp: request timeout'));
    },
    () => undefined,
  );

  // The outer `try` owns the cleanup, the inner one turns a fetch failure into
  // the right error. Nested rather than one `try/catch/finally` so the `finally`
  // is reached only by a return or an unwinding throw — every arm of the inner
  // `catch` throws, and there is no fall-through edge into the cleanup. The
  // `finally` body itself runs on every call.
  const dispatcher = pin === undefined ? undefined : pinnedAgent(pin);
  try {
    try {
      const response = await globalThis.fetch(target, {
        ...spec,
        redirect: 'error',
        signal: controller.signal,
        // Not in the DOM `RequestInit`; Node's `fetch` reads it (P-15 § 3).
        ...(dispatcher === undefined ? {} : { dispatcher }),
      } as RequestInit);
      const rawChunk = ctx.retryClass === 'chunk' && ctx.method === 'PUT';
      const { status, headers } = response;
      // Chunk receipts and terminal refusals are raw HTTP (§ 4.8). Losing an
      // optional body after a 201 must not submit the last bytes a second time.
      if (rawChunk && status < 500) {
        const body: ReadableStream<Uint8Array> | null = response.body;
        if (body !== null) void body.cancel().catch(() => undefined);
        return { status, headers, bodyText: '' };
      }
      try {
        return { status, headers, bodyText: await readBoundedBody(response, cap) };
      } catch (error) {
        // A 5xx diagnostic can be truncated independently of Retry-After.
        // Leave the size cap, cancellation and timeout dispositions intact.
        if (!rawChunk || controller.signal.aborted || error instanceof ResponseTooLarge) {
          throw error;
        }
        return { status, headers, bodyText: '' };
      }
    } catch (error) {
      if (firstCause === 'caller') throw abortReason;
      if (firstCause === 'timeout') throw timeoutFailure(ctx);
      if (error instanceof ResponseTooLarge) {
        controller.abort();
        const ambiguous = ctx.retryClass === 'init';
        throw new TikTokError({
          kind: ambiguous ? 'network' : 'api',
          code: ambiguous ? 'network_ambiguous' : 'upstream_error',
          message:
            'TikTok response exceeded the ' +
            String(cap) +
            '-byte cap and was discarded.',
          retryable: false,
          remediation: ambiguous
            ? reconcileHint(ctx)
            : 'Check the upstream response size before retrying.',
        });
      }
      throw transportFailure(error, ctx);
    }
  } finally {
    stopTimer.abort();
    await timer;
    detachCallerAbort();
    await dispatcher?.destroy();
  }
}
