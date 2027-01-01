import { redactText } from '../redact.js';

/** Length cap for the body snippet carried in a CC-B2 error message. */
const BODY_SNIPPET_MAX = 200;

/** Length cap for upstream free text quoted into an error message. */
export const UPSTREAM_TEXT_MAX = 200;

// ---------------------------------------------------------------------------
// internals: logging, small helpers
// ---------------------------------------------------------------------------

/**
 * The only form of a URL that may appear in a log line, an error message or an
 * exception: `origin + pathname`. The query string of an `upload_url` carries
 * the `upload_token`, and userinfo carries credentials — both live outside this
 * projection (SECURITY.md § 2.5). An unparsable input yields a placeholder
 * rather than an echo of the raw value.
 */
export function safeUrlText(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return '<unparsable url>';
  }
  // Opaque-origin schemes (`data:`, `ftp:`) stringify their origin as "null".
  const origin =
    parsed.origin === 'null' ? `${parsed.protocol}//${parsed.host}` : parsed.origin;
  return `${origin}${parsed.pathname}`;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return undefined;
  return value as Record<string, unknown>;
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Check the digits after the decimal point once the JSON exponent is applied. */
function hasFractionalPart(source: string): boolean {
  const [mantissa = '', exponent = '0'] = source.split(/[eE]/);
  const [whole = '', fraction = ''] = mantissa.split('.');
  const places = fraction.length - Number(exponent);
  return places > 0 && /[1-9]/.test((whole + fraction).slice(-places));
}

// These fields must represent whole units on the wire (CC-C8, CC-C9).
const WHOLE_FIELDS = new Set([
  'create_time',
  'view_count',
  'like_count',
  'comment_count',
  'share_count',
  'follower_count',
  'following_count',
  'likes_count',
  'video_count',
]);

// CC-C8: an unquoted integer is never a caption, link or embed snippet.
const VIDEO_TEXT_FIELDS = new Set([
  'title',
  'video_description',
  'share_url',
  'cover_image_url',
  'embed_link',
  'embed_html',
]);

/**
 * TikTok ids are int64 and some arrive as bare JSON numbers
 * (`publicaly_available_post_id`). Past 2^53 a `number` silently rounds to a
 * different id, so an integer that does not fit is kept as its exact source
 * digits instead — the one lossless representation. Uses the reviver's
 * source-text context (Node 22+).
 */
function keepUnsafeIntegers(
  key: string,
  value: unknown,
  context: { source: string },
): unknown {
  // CC-C1: 1e-400 parses as 0, a valid but unrelated cursor. Only the reviver
  // can still tell whether a safe integer came from a fractional wire value.
  if (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    (key === 'cursor' || WHOLE_FIELDS.has(key)) &&
    hasFractionalPart(context.source)
  ) {
    // Drop an unusable cursor, but keep a malformed measurement present.
    // The API layer must reject it when selected, not assume a missing zero.
    return key === 'cursor' ? undefined : null;
  }
  return typeof value === 'number' &&
    !Number.isSafeInteger(value) &&
    /^-?\d+$/.test(context.source)
    ? context.source
    : value;
}

/** CC-B2: a body that is not JSON is an outcome, not an exception. */
export function parseJsonBody(
  text: string,
): { ok: true; value: unknown } | { ok: false } {
  if (text.trim() === '') return { ok: false };
  // The reviver sees each array element before it knows the field name. Mark
  // rounded fractions on the owning array, then reject them only in post ids.
  const rounded = new WeakMap<unknown[], number[]>();
  // Wait for the videos array before marking a converted number invalid. Other
  // objects and quoted strings with identical digits keep their exact text.
  const convertedText = new WeakMap<object, string[]>();
  function revive(
    this: unknown,
    key: string,
    value: unknown,
    context: { source: string },
  ): unknown {
    if (
      Array.isArray(this) &&
      typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      /[.eE]/.test(context.source) &&
      hasFractionalPart(context.source)
    ) {
      const indices = rounded.get(this) ?? [];
      indices.push(Number(key));
      rounded.set(this, indices);
    }
    if (
      Array.isArray(value) &&
      (key === 'publicaly_available_post_id' || key === 'publicly_available_post_id')
    ) {
      for (const index of rounded.get(value) ?? []) value[index] = null;
    }
    const parsed = keepUnsafeIntegers(key, value, context);
    if (
      typeof value === 'number' &&
      typeof parsed === 'string' &&
      VIDEO_TEXT_FIELDS.has(key)
    ) {
      const row = asRecord(this);
      if (row) {
        const fields = convertedText.get(row) ?? [];
        fields.push(key);
        convertedText.set(row, fields);
      }
    }
    if (key === 'videos' && Array.isArray(value)) {
      for (const item of value as unknown[]) {
        const row = asRecord(item);
        if (!row) continue;
        for (const field of convertedText.get(row) ?? []) row[field] = null;
      }
    }
    return parsed;
  }
  try {
    return {
      ok: true,
      value: JSON.parse(text, revive as Parameters<typeof JSON.parse>[1]) as unknown,
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Whitespace-collapsed and redacted — in that order, and BEFORE any caller
 * truncates. `redactText` scrubs registered secrets by exact match, so a token
 * the length cap cuts in half is no longer a match and its surviving prefix
 * would reach the message; `TikTokError` redacting again on construction cannot
 * put it back together. Redaction is idempotent, so the later pass is free.
 */
function redactSnippet(text: string): string {
  return redactText(text).replace(/\s+/g, ' ').trim();
}

function boundedPrefix(text: string, max: number): string {
  if (max === 0) return '';
  const straddles = (text.codePointAt(max - 1) ?? 0) > 0xffff;
  return text.slice(0, straddles ? max - 1 : max);
}

/** Whitespace-collapsed, redacted, length-capped body excerpt for a CC-B2 message. */
export function bodySnippet(text: string): string {
  const oneLine = redactSnippet(text);
  if (oneLine === '') return '<empty body>';
  return oneLine.length <= BODY_SNIPPET_MAX
    ? oneLine
    : `${boundedPrefix(oneLine, BODY_SNIPPET_MAX)}…[truncated]`;
}

export function cap(text: string, max: number): string {
  const oneLine = redactSnippet(text);
  return oneLine.length <= max ? oneLine : `${boundedPrefix(oneLine, max)}…`;
}

/**
 * An upstream-supplied identifier on its way into an error message. An
 * `error.code` or a `log_id` is as unbounded as any other string TikTok sends,
 * so `UPSTREAM_TEXT_MAX` has to bind on those too: the human-readable message
 * is not the only field a hostile or broken server controls.
 */
export function upstreamText(value: string | undefined): string | undefined {
  return value === undefined ? undefined : cap(value, UPSTREAM_TEXT_MAX);
}
