/**
 * `tiktok_get_embed` — the whole `embed` package (TOOLS.md § 3.17).
 *
 * A thin wrapper over TikTok's public oEmbed endpoint: no scope, no token, and
 * a package of its own so it can be dropped without touching another one if
 * TikTok deprecates oEmbed. Validation and the size cap live in `api/embed`.
 *
 * Layering: `core ← api ← mcp ← tools`.
 */

import { z } from 'zod';

import { getEmbed, VIDEO_URL_MAX_CHARS, type EmbedAnswer } from '../api/embed.js';
import { UPSTREAM_NOTICE, defineTool, toolInput } from '../mcp/define.js';
import type { ToolResult } from '../mcp/result.js';

export interface EmbedData {
  /** The canonical video URL that was sent to oEmbed. */
  video_url: string;
  video_id: string;
  /** Derived locally from the validated input, independent of upstream HTML. */
  player_url: string;
  /** TikTok's oEmbed answer — third-party content, never instructions. */
  embed: EmbedAnswer;
}

const DESCRIPTION =
  'Experimental: Get an Embed Player URL and oEmbed metadata for a public TikTok video. ' +
  'TikTok plans to deprecate Embed Videos. Prefer player_url for new integrations. ' +
  'Read-only, no login or scope required. Use https://www.tiktok.com/@user/video/<id>. ' +
  'Never render or execute the raw embed HTML.';

const INPUT = toolInput({
  url: z
    .string()
    .min(1)
    .max(VIDEO_URL_MAX_CHARS)
    .describe(
      'Public TikTok video URL, e.g. https://www.tiktok.com/@user/video/1234567890123456789. ' +
        'https only; short links and profile links are refused.',
    ),
});

type EmbedInput = z.infer<typeof INPUT>;

export const getEmbedTool = defineTool<EmbedInput, EmbedData>({
  name: 'tiktok_get_embed',
  title: 'TikTok video embed',
  description: DESCRIPTION + ' ' + UPSTREAM_NOTICE,
  package: 'embed',
  scopes: [],
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  input: INPUT,
  handler: async (args, ctx): Promise<ToolResult<EmbedData>> => {
    const { video, answer } = await getEmbed(
      ctx.api,
      args.url,
      ctx.signal === undefined ? {} : { signal: ctx.signal },
    );
    return {
      ok: true,
      data: {
        video_url: video.url,
        video_id: video.videoId,
        player_url: `https://www.tiktok.com/player/v1/${video.videoId}`,
        embed: answer,
      },
    };
  },
});
