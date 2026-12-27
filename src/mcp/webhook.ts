/**
 * The webhook receiver and its event log (ARCHITECTURE.md § 6.1,
 * CONTRACTS.md § `mcp/webhook.ts`, CONFIGURATION.md § Webhooks).
 *
 * TikTok pushes publish-status and authorization events to one public HTTPS
 * URL per app. Under `TT_TRANSPORT=http` with `TT_WEBHOOK_PATH` set, the HTTP
 * transport hands every POST on that path here instead of to MCP. The path is
 * exempt from the bearer — TikTok cannot present one — and is authenticated by
 * the `TikTok-Signature` HMAC instead (`api/webhook`), keyed with the app's
 * client secret as the env file holds it *now*, so a rotated secret takes
 * effect without a restart.
 *
 * What the receiver answers decides whether TikTok retries:
 *
 * - **200** — accepted and recorded, or a redelivery of an event already
 *   recorded. Delivery is at-least-once; a duplicate is success, not news.
 * - **401** — no, a malformed, a stale or a wrong signature. Logged with the
 *   reason, never with the header.
 * - **400** — a genuine signature over a body that is not an event, or an event
 *   for another app. Retrying cannot fix either.
 * - **500** — the event could not be written. TikTok retries for 72 hours, so
 *   refusing is how a full disk loses nothing.
 * - **503** — no app credentials are configured yet; TikTok retries too.
 *
 * The log is `webhooks.ndjson` beside the env file — one JSON line per event,
 * `0600`, one rotated generation past {@link WEBHOOK_LOG_MAX_BYTES}. Only this
 * process writes it (the receiver lives in the one HTTP server), so rotation
 * needs no lock; readers merge both generations and dedupe by digest, which
 * also covers a redelivery that crossed a restart.
 *
 * Layering: `core ← api ← mcp ← tools`.
 */

import { mkdir, open, readFile, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  allowsMissingWebhookUser,
  canonicalWebhookEvent,
  eventDigest,
  eventPublishId,
  parseWebhookEvent,
  verifyWebhookSignature,
} from '../api/webhook.js';
import { isRenderableUnixTime } from '../core/calendar.js';
import { systemClock, type Clock } from '../core/clock.js';
import {
  displayPath,
  listProfiles,
  readEnvFile,
  readProfile,
  resolveEnvFilePath,
} from '../core/config.js';
import { TikTokError } from '../core/errors.js';
import type { Logger } from '../core/log.js';
import {
  type OAuthState,
  forgetRevokedProfile,
  type ForgetOutcome,
} from '../core/oauth.js';
import { redactText } from '../core/redact.js';
import type { Settings } from '../core/settings.js';
import { cancelRevokedPublishes } from './schedule.js';

/** The record-shape version. Additive-only. */
export const WEBHOOK_LOG_VERSION = 1;

/** Past this size the next append first rotates the file to `.1`. */
export const WEBHOOK_LOG_MAX_BYTES = 1_048_576;

/** How many recent digests the receiver remembers to answer redeliveries. */
export const RECENT_DIGESTS = 1024;

const WEBHOOK_LOG_FILE = 'webhooks.ndjson';
const ROTATED_SUFFIX = '.1';
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

/** One persisted event. */
export interface WebhookRecord {
  v: 1;
  /** ISO-8601 UTC, this server's receipt time. */
  received_at: string;
  /** SHA-256 of the raw body — the dedupe key. */
  digest: string;
  event: string;
  /** Unix seconds, TikTok's time of the event. */
  create_time: number;
  user_openid?: string;
  /** The local profile whose `open_id` matches, when one does. */
  profile?: string;
  publish_id?: string;
  content: Record<string, unknown>;
}

/** `webhooks.ndjson` beside the resolved env file. */
export function resolveWebhookLogPath(envFile?: string): string {
  return join(dirname(envFile ?? resolveEnvFilePath(process.env)), WEBHOOK_LOG_FILE);
}

// writing ---------------------------------------------------------------

async function fileSize(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).size;
  } catch {
    return undefined;
  }
}

/** One complete line per `write()` on an `O_APPEND` fd, rotating first when due. */
export async function appendWebhookRecord(
  path: string,
  record: WebhookRecord,
  maxBytes: number = WEBHOOK_LOG_MAX_BYTES,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: DIR_MODE });
  const size = await fileSize(path);
  if (size !== undefined && size >= maxBytes) {
    if (process.platform !== 'win32') {
      const previous = await open(path, 'a');
      try {
        await previous.chmod(FILE_MODE);
      } finally {
        await previous.close();
      }
    }
    await rename(path, `${path}${ROTATED_SUFFIX}`);
  }
  const line = `${JSON.stringify(record)}\n`;
  const handle = await open(path, 'a', FILE_MODE);
  try {
    if (process.platform !== 'win32') await handle.chmod(FILE_MODE);
    const { bytesWritten } = await handle.write(line);
    const expected = Buffer.byteLength(line);
    if (bytesWritten !== expected) {
      throw new Error(
        `short webhook log write: ${String(bytesWritten)} of ${String(expected)} bytes`,
      );
    }
  } finally {
    await handle.close();
  }
}

// reading ---------------------------------------------------------------

export function isWebhookRecord(value: unknown): value is WebhookRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r['v'] === WEBHOOK_LOG_VERSION &&
    typeof r['received_at'] === 'string' &&
    typeof r['digest'] === 'string' &&
    typeof r['event'] === 'string' &&
    isRenderableUnixTime(r['create_time']) &&
    (typeof r['user_openid'] === 'string' ||
      (r['user_openid'] === undefined &&
        r['profile'] === undefined &&
        allowsMissingWebhookUser(r['event']))) &&
    typeof r['content'] === 'object' &&
    r['content'] !== null &&
    !Array.isArray(r['content'])
  );
}

async function readGeneration(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new TikTokError({
      kind: 'internal',
      code: 'webhook_log_unreadable',
      message:
        `The webhook event log at ${displayPath(path)} exists but cannot be read. Ask the user to check ` +
        'its permissions; events TikTok sends are still recorded while the file can be appended to.',
      retryable: false,
      cause,
    });
  }
}

export interface WebhookLogRead {
  /** Oldest first, one per digest. */
  records: WebhookRecord[];
  skippedLines: number;
  /** Whether either generation exists. */
  exists: boolean;
}

/** Both generations, oldest first, deduped by digest; bad lines are counted. */
export async function readWebhookLog(path: string): Promise<WebhookLogRead> {
  const rotated = await readGeneration(`${path}${ROTATED_SUFFIX}`);
  const current = await readGeneration(path);
  const records: WebhookRecord[] = [];
  const seen = new Set<string>();
  let skippedLines = 0;
  for (const raw of `${rotated ?? ''}\n${current ?? ''}`.split('\n')) {
    if (raw.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      skippedLines += 1;
      continue;
    }
    if (!isWebhookRecord(parsed)) {
      skippedLines += 1;
      continue;
    }
    if (seen.has(parsed.digest)) continue;
    seen.add(parsed.digest);
    parsed.event = canonicalWebhookEvent(parsed.event);
    const publishId = parsed.publish_id ?? eventPublishId(parsed);
    if (publishId !== undefined) parsed.publish_id = publishId;
    records.push(parsed);
  }
  return {
    records,
    skippedLines,
    exists: rotated !== undefined || current !== undefined,
  };
}

// identity --------------------------------------------------------------

/** Who an event may come from, and which local profile each `open_id` is. */
export interface WebhookIdentity {
  clientKey: string;
  clientSecret: string;
  /** `open_id` → profile name; the first profile in sort order wins a tie. */
  profiles: ReadonlyMap<string, string>;
}

/**
 * The first configured app and its own profile map, for single-app callers.
 * `undefined` when no app credentials are configured. A profile that cannot be
 * read (a broken expiry, say) only drops out of the map: it must not stop
 * events for every other profile.
 */
export async function readWebhookIdentity(
  envFile: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<WebhookIdentity | undefined> {
  return (await readApps(envFile, env))[0];
}

async function readApps(
  envFile: string,
  env: NodeJS.ProcessEnv,
): Promise<WebhookIdentity[]> {
  const snapshot = await readEnvFile(envFile);
  const apps: Array<{
    clientKey: string;
    clientSecret: string;
    profiles: Map<string, string>;
  }> = [];
  for (const name of listProfiles(snapshot, env)) {
    let credentials;
    try {
      credentials = readProfile(name, snapshot, env);
    } catch {
      continue;
    }
    const { clientKey, clientSecret, openId } = credentials;
    let app = apps.find(
      (item) => item.clientKey === clientKey && item.clientSecret === clientSecret,
    );
    if (app === undefined) {
      app = { clientKey, clientSecret, profiles: new Map() };
      apps.push(app);
    }
    if (openId !== undefined && !app.profiles.has(openId)) app.profiles.set(openId, name);
  }
  return apps;
}

async function fileVersion(path: string): Promise<string> {
  try {
    const info = await stat(path, { bigint: true });
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    throw error;
  }
}

/** Prime before the first POST and coalesce concurrent rotation checks. */
function appCache(path: string) {
  let current: WebhookIdentity[] = [];
  let version: string | undefined;
  let loading: Promise<WebhookIdentity[]> | undefined;
  async function reload() {
    const next = await fileVersion(path);
    if (next !== version) {
      current = await readApps(path, process.env);
      version = next;
    }
    return current;
  }
  function refresh() {
    loading ??= reload().finally(() => {
      loading = undefined;
    });
    return loading;
  }
  // Errors are retried and reported by the receiver on delivery.
  void refresh().catch(() => undefined);
  return { identity: () => Promise.resolve(current), refresh };
}

// receiving -------------------------------------------------------------

export interface WebhookReceiverOptions {
  /** Cached app identities, with a single identity accepted for existing callers. */
  identity: () => Promise<WebhookIdentity | WebhookIdentity[] | undefined>;
  /** Reload changed credentials after checking the cached signatures. */
  refresh?: () => Promise<WebhookIdentity[]>;
  logPath: string;
  clock: Clock;
  log: Logger;
  /** `TT_WEBHOOK_TOLERANCE_S`. */
  toleranceS: number;
  /**
   * Called once per newly recorded event, after it is on disk. Not awaited:
   * TikTok gets its answer without waiting for whatever the event sets off.
   */
  onEvent?: (record: WebhookRecord) => void | Promise<void>;
  /** A test seam; defaults to {@link WEBHOOK_LOG_MAX_BYTES}. */
  maxBytes?: number;
}

export interface WebhookDelivery {
  signature: string | undefined;
  rawBody: Buffer;
}

/** Takes one verified-or-not delivery and answers the HTTP status to send. */
export type WebhookReceiver = (delivery: WebhookDelivery) => Promise<number>;

export function createWebhookReceiver(opts: WebhookReceiverOptions): WebhookReceiver {
  const log = opts.log.child({ component: 'webhook' });
  // Insertion-ordered, so the oldest digest is the first one evicted.
  const recent = new Set<string>();
  const remember = (digest: string): void => {
    recent.add(digest);
    if (recent.size > RECENT_DIGESTS) {
      const [oldest] = recent;
      recent.delete(oldest as string);
    }
  };

  let seeded = false;
  let writes = Promise.resolve();
  return async ({ signature, rawBody }) => {
    let reason = 'mismatch';
    const verify = (apps: WebhookIdentity[]) =>
      apps.filter((app) => {
        const check = verifyWebhookSignature({
          header: signature,
          rawBody,
          clientSecret: app.clientSecret,
          nowMs: opts.clock.now(),
          toleranceS: opts.toleranceS,
        });
        if (!check.ok) reason = check.reason;
        return check.ok;
      });
    let apps: WebhookIdentity[];
    let matches: WebhookIdentity[];
    try {
      const cached = await opts.identity();
      apps = cached === undefined ? [] : Array.isArray(cached) ? cached : [cached];
      matches = verify(apps);
      if (opts.refresh !== undefined) {
        const updated = await opts.refresh();
        if (updated !== apps) {
          apps = updated;
          matches = verify(apps);
        }
      }
    } catch (cause) {
      log.error('webhook refused: the env file could not be read', {
        status: 503,
        reason: redactText(String(cause)),
      });
      return 503;
    }
    if (apps.length === 0) {
      log.warn('webhook refused: no app credentials are configured', { status: 503 });
      return 503;
    }
    if (matches.length === 0) {
      log.warn('webhook refused: signature rejected', { status: 401, reason });
      return 401;
    }
    const event = parseWebhookEvent(rawBody);
    if (event === undefined) {
      log.warn('webhook refused: the body is not a TikTok event', { status: 400 });
      return 400;
    }
    const identity = matches.find((app) => event.client_key === app.clientKey);
    if (identity === undefined) {
      log.warn('webhook refused: the event names another app', { status: 400 });
      return 400;
    }
    const digest = eventDigest(rawBody);
    const profile =
      event.user_openid === undefined
        ? undefined
        : identity.profiles.get(event.user_openid);
    const publishId = eventPublishId(event);
    const record: WebhookRecord = {
      v: WEBHOOK_LOG_VERSION,
      received_at: new Date(opts.clock.now()).toISOString(),
      digest,
      event: event.event,
      create_time: event.create_time,
      ...(event.user_openid === undefined ? {} : { user_openid: event.user_openid }),
      ...(profile === undefined ? {} : { profile }),
      ...(publishId === undefined ? {} : { publish_id: publishId }),
      content: event.content,
    };
    // Only authenticated events enter the serialized check/append section.
    // Retry a failed seed or append rather than counting it as delivered.
    const write = writes.then(async () => {
      if (!seeded) {
        const previous = await readWebhookLog(opts.logPath);
        for (const entry of previous.records.slice(-RECENT_DIGESTS))
          remember(entry.digest);
        seeded = true;
      }
      if (recent.has(digest)) return false;
      await appendWebhookRecord(opts.logPath, record, opts.maxBytes);
      remember(digest);
      return true;
    });
    writes = write.then(
      () => undefined,
      () => undefined,
    );
    try {
      if (!(await write)) {
        log.debug('webhook redelivery ignored', { event: event.event });
        return 200;
      }
    } catch (cause) {
      log.error('webhook event could not be recorded; TikTok will redeliver it', {
        status: 500,
        path: opts.logPath,
        reason: redactText(String(cause)),
      });
      return 500;
    }
    log.info('webhook event recorded', {
      event: event.event,
      ...(profile === undefined ? {} : { profile }),
      ...(publishId === undefined ? {} : { publish_id: publishId }),
    });
    void opts.onEvent?.(record);
    return 200;
  };
}

/** What the HTTP transport needs to serve the receiver. */
export interface WebhookRoute {
  path: string;
  receive: WebhookReceiver;
}

/**
 * The receiver as `TT_WEBHOOK_PATH` configures it, or `undefined` when no path
 * is set. The composition root's whole share of the wiring.
 */
export function webhookRouteFor(
  settings: Settings,
  log: Logger,
  clock: Clock,
  onEvent?: (record: WebhookRecord) => void | Promise<void>,
): WebhookRoute | undefined {
  if (settings.webhookPath === undefined) return undefined;
  const envFile = settings.envFile ?? resolveEnvFilePath(process.env);
  return {
    path: settings.webhookPath,
    receive: createWebhookReceiver({
      ...appCache(envFile),
      logPath: resolveWebhookLogPath(envFile),
      clock,
      log,
      toleranceS: settings.webhookToleranceS,
      ...(onEvent === undefined ? {} : { onEvent }),
    }),
  };
}

// revocation ------------------------------------------------------------

/** The event TikTok sends when the user removes this app's access. */
export const AUTHORIZATION_REMOVED = 'authorization.removed';

export interface RevocationListenerOptions {
  readonly oauth: OAuthState;
  log: Logger;
  /** The local clear; {@link forgetRevokedProfile} unless a test swaps it. */
  forget?: (profile: string, openId: string) => Promise<ForgetOutcome>;
  /** Schedule storage follows the same env file as the credential clear. */
  cancelPending?: (profile: string, openId: string) => Promise<number>;
  /**
   * Called after a profile's tokens were cleared, so clients hear about it at
   * once rather than on the credential watch's next poll.
   */
  onRevoked?: (profile: string) => Promise<void>;
}

/**
 * The `onEvent` hook that acts on `authorization.removed`: the named profile's
 * tokens are cleared locally (no upstream call — the grant is already gone),
 * then `onRevoked` runs. Every other event, and one from an `open_id` no
 * profile held, is ignored. The returned promise never rejects; a failure is
 * logged, since the event itself is already safely on disk.
 */
export function revocationListener(
  opts: RevocationListenerOptions,
): (record: WebhookRecord) => Promise<void> {
  const log = opts.log.child({ component: 'webhook' });
  const forget =
    opts.forget ??
    ((profile: string, openId: string) =>
      forgetRevokedProfile(opts.oauth, profile, openId, { logger: log }));
  const cancel =
    opts.cancelPending ??
    ((profile: string, openId: string) =>
      cancelRevokedPublishes(systemClock, profile, { logger: log }, openId));
  return async (record) => {
    if (
      record.event !== AUTHORIZATION_REMOVED ||
      record.profile === undefined ||
      !record.user_openid
    )
      return;
    const profile = record.profile;
    try {
      const outcome = await forget(profile, record.user_openid);
      if (outcome !== 'other-account') {
        try {
          await cancel(profile, record.user_openid);
        } catch (cause) {
          log.error(
            'Revocation could not cancel pending publishes. Stop run-queue and check schedule.json before signing in again.',
            { profile, reason: redactText(String(cause)) },
          );
        }
      }
      if (outcome === 'unwritable') {
        log.error(
          'TikTok reported the access removed, but the tokens could not be cleared from the env file; remove them by hand',
          { profile },
        );
        return;
      }
      if (outcome !== 'cleared') {
        log.info('TikTok reported the access removed; nothing to clear', {
          profile,
          outcome,
        });
        return;
      }
      log.warn('TikTok reported the access removed; the tokens were cleared', {
        profile,
      });
      await opts.onRevoked?.(profile);
    } catch (cause) {
      log.error('the access removal could not be applied', {
        profile,
        reason: redactText(String(cause)),
      });
    }
  };
}
