/**
 * `src/api/video.ts` — `POST /v2/video/list/` and `POST /v2/video/query/`.
 *
 * The corner cases this module owns are the ones that cost a caller money if
 * they are guessed, so each has its own case: the cursor is opaque and
 * round-trips in the JSON type TikTok used (CC-C1), an empty page with
 * `has_more: true` is legal (CC-C2), `max_count` is clamped locally rather than
 * sent out of range (CC-C5), more than 20 ids is a local rejection (CC-C6), and
 * ids TikTok silently omits come back as `missingIds` (CC-C7).
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createApiContext, type ApiContext } from '../src/api/context.js';
import {
  DEFAULT_VIDEO_FIELDS,
  listVideos,
  MAX_QUERY_IDS,
  queryVideos,
  VIDEO_FIELDS,
} from '../src/api/video.js';
import { isTikTokError } from '../src/core/errors.js';
import { createLogger } from '../src/core/log.js';
import { loadSettings } from '../src/core/settings.js';
import {
  baselineEnv,
  mockClock,
  scriptFetch,
  ttEnvelope,
  withFetch,
  type RecordedCall,
} from './helpers.js';

const NOOP_LOGGER = createLogger({ level: 'error' });

function apiCtx(): ApiContext {
  return createApiContext({
    profile: 'DEFAULT',
    settings: loadSettings(baselineEnv()),
    log: NOOP_LOGGER,
    clock: mockClock(),
    refresh: () => Promise.resolve('test-access-token-DEFAULT'),
  });
}

/** The JSON body of a recorded call, as a plain record. */
function bodyOf(call: RecordedCall | undefined): Record<string, unknown> {
  assert.ok(call !== undefined, 'expected a recorded request');
  return call.json() as Record<string, unknown>;
}

/** The `fields` query parameter of a recorded call, split back into names. */
function fieldsOf(call: RecordedCall | undefined): string[] {
  assert.ok(call !== undefined, 'expected a recorded request');
  const query = new URL(call.url).searchParams.get('fields');
  assert.ok(query !== null, 'expected a fields query parameter');
  return query.split(',');
}

// ---------------------------------------------------------------------------
// listVideos
// ---------------------------------------------------------------------------

test('listVideos requests the default field set and the full page size', async () => {
  const stub = scriptFetch([ttEnvelope({ videos: [], cursor: 0, has_more: false })]);
  const page = await withFetch(stub, async () => listVideos(apiCtx(), {}));

  assert.equal(stub.calls[0]?.method, 'POST');
  assert.equal(new URL(stub.calls[0]?.url ?? '').pathname, '/v2/video/list/');
  assert.deepEqual(fieldsOf(stub.calls[0]), [...DEFAULT_VIDEO_FIELDS]);
  assert.deepEqual(bodyOf(stub.calls[0]), { max_count: 20 });
  assert.deepEqual(page, { videos: [], cursor: '0', hasMore: false });
});

test('list and query only return the selected fields plus the video id', async () => {
  const row = {
    id: 'v1',
    title: 'selected by default',
    view_count: 0,
    embed_html: '<div>extra</div>',
    cover_image_url: 'https://example.invalid/cover',
    unexpected: 'extra',
  };
  const stub = scriptFetch([
    ttEnvelope({ videos: [row], has_more: false }),
    ttEnvelope({ videos: [row] }),
  ]);
  await withFetch(stub, async () => {
    const page = await listVideos(apiCtx(), {});
    assert.deepEqual(page.videos, [{ id: row.id, title: row.title, view_count: 0 }]);
    const query = await queryVideos(apiCtx(), [row.id], {
      fields: ['cover_image_url', 'like_count'],
    });
    assert.deepEqual(query.videos, [{ id: 'v1', cover_image_url: row.cover_image_url }]);
  });
});

test('cc-c8: list and query reject malformed selected video fields', async () => {
  for (const [field, value] of [
    ['title', { text: 'private-marker' }],
    ['share_url', ['private-marker']],
    ['create_time', 'private-marker'],
    ['create_time', 1.25],
    ['create_time', 8_640_000_000_001],
    ['view_count', 'private-marker'],
    ['view_count', -1],
    ['like_count', 0.5],
    ['comment_count', -3],
    ['share_count', 1.25],
    ['duration', null],
  ] as const) {
    const data = { videos: [{ id: 'v1', [field]: value }] };
    const stub = scriptFetch([ttEnvelope(data), ttEnvelope(data), ttEnvelope(data)]);
    await withFetch(stub, async () => {
      for (const request of [
        () => listVideos(apiCtx(), { fields: [field] }),
        () => queryVideos(apiCtx(), ['v1'], { fields: [field] }),
      ]) {
        await assert.rejects(request(), (error: unknown) => {
          assert.ok(isTikTokError(error));
          assert.equal(error.code, 'upstream_error');
          assert.ok(error.message.includes(`videos[].${field}`));
          assert.ok(!error.message.includes('private-marker'));
          return true;
        });
      }
      const { videos } = await listVideos(apiCtx(), { fields: ['id'] });
      assert.deepEqual(videos, [{ id: 'v1' }]);
    });
  }
});

test('cc-c8: large integer literals are invalid in selected video text', async () => {
  const digits = '9007199254740993';
  const row = `{"id":${digits},"title":${digits},"share_url":-${digits}}`;
  const body = `{"data":{"videos":[${row}]},"error":{"code":"ok"}}`;
  const reply = () =>
    new Response(body, { headers: { 'content-type': 'application/json' } });
  const stub = scriptFetch([reply(), reply(), reply()]);
  await withFetch(stub, async () => {
    await assert.rejects(listVideos(apiCtx(), { fields: ['title'] }), {
      code: 'upstream_error',
    });
    await assert.rejects(queryVideos(apiCtx(), [digits], { fields: ['share_url'] }), {
      code: 'upstream_error',
    });
    const page = await listVideos(apiCtx(), { fields: ['id'] });
    assert.deepEqual(page.videos, [{ id: digits }]);
  });
});

test('cc-c8: rounded fractions cannot become views or creation dates', async () => {
  for (const [field, raw] of [
    ['view_count', '9.99999999999999999E-1'],
    ['create_time', '1700000000.00000001'],
  ] as const) {
    const row = `{"id":"v1","${field}":${raw}}`;
    const body = `{"data":{"videos":[${row}]},"error":{"code":"ok"}}`;
    const reply = () =>
      new Response(body, { headers: { 'content-type': 'application/json' } });
    const stub = scriptFetch([reply(), reply()]);
    await withFetch(stub, async () => {
      await assert.rejects(listVideos(apiCtx(), {}), { code: 'upstream_error' });
      await assert.rejects(queryVideos(apiCtx(), ['v1']), { code: 'upstream_error' });
    });
  }
});

test('the id is always requested, whatever fields the caller asked for', async () => {
  const stub = scriptFetch([ttEnvelope({ videos: [], has_more: false })]);
  await withFetch(stub, async () => listVideos(apiCtx(), { fields: ['title'] }));

  assert.deepEqual(fieldsOf(stub.calls[0]), ['id', 'title']);
});

test('cc-c5: max_count is clamped into 1–20 instead of being sent out of range', async () => {
  const stub = scriptFetch([
    ttEnvelope({ videos: [], has_more: false }),
    ttEnvelope({ videos: [], has_more: false }),
    ttEnvelope({ videos: [], has_more: false }),
  ]);
  await withFetch(stub, async () => {
    await listVideos(apiCtx(), { maxCount: 0 });
    await listVideos(apiCtx(), { maxCount: 999 });
    await listVideos(apiCtx(), { maxCount: 7.9 });
  });

  assert.equal(bodyOf(stub.calls[0])['max_count'], 1);
  assert.equal(bodyOf(stub.calls[1])['max_count'], 20);
  assert.equal(bodyOf(stub.calls[2])['max_count'], 7);
});

test('cc-c1: a numeric cursor round-trips as a JSON number, anything else as a string', async () => {
  const stub = scriptFetch([
    ttEnvelope({ videos: [], has_more: false }),
    ttEnvelope({ videos: [], has_more: false }),
    ttEnvelope({ videos: [], has_more: false }),
  ]);
  await withFetch(stub, async () => {
    await listVideos(apiCtx(), { cursor: '1712345678000' });
    await listVideos(apiCtx(), { cursor: 'eyJvZmZzZXQiOjIwfQ==' });
    // Too large for a lossless number round trip: echoed verbatim, not rounded.
    await listVideos(apiCtx(), { cursor: '99999999999999999999' });
  });

  assert.equal(bodyOf(stub.calls[0])['cursor'], 1712345678000);
  assert.equal(bodyOf(stub.calls[1])['cursor'], 'eyJvZmZzZXQiOjIwfQ==');
  assert.equal(bodyOf(stub.calls[2])['cursor'], '99999999999999999999');
});

test('cc-c1: only canonical safe signed integers become JSON numbers', async () => {
  for (const [cursor, expected] of [
    ['-1', -1],
    ['-9007199254740991', Number.MIN_SAFE_INTEGER],
    ['-9007199254740993', '-9007199254740993'],
    ['-0', '-0'],
    ['-01', '-01'],
    ['+1', '+1'],
    ['-1.0', '-1.0'],
    ['-1e1', '-1e1'],
    [' 1', ' 1'],
  ] as const) {
    const stub = scriptFetch([ttEnvelope({ videos: [], has_more: false })]);
    await withFetch(stub, async () => listVideos(apiCtx(), { cursor }));
    assert.equal(bodyOf(stub.calls[0])['cursor'], expected, cursor);
  }
});

test('cc-c1: no cursor means "from the start" — the key is absent, not empty', async () => {
  const stub = scriptFetch([ttEnvelope({ videos: [], has_more: false })]);
  await withFetch(stub, async () => listVideos(apiCtx(), {}));

  assert.equal('cursor' in bodyOf(stub.calls[0]), false);
});

test('cc-c1: the response cursor is carried as an opaque string, never parsed', async () => {
  const stub = scriptFetch([
    ttEnvelope({ videos: [], cursor: 1712345678000, has_more: true }),
    ttEnvelope({ videos: [], cursor: 'opaque-token', has_more: true }),
    ttEnvelope({ videos: [], has_more: true }),
    ttEnvelope({ videos: [], cursor: null, has_more: true }),
  ]);
  const pages = await withFetch(stub, async () => [
    await listVideos(apiCtx(), {}),
    await listVideos(apiCtx(), {}),
    await listVideos(apiCtx(), {}),
    await listVideos(apiCtx(), {}),
  ]);

  assert.deepEqual(
    pages.map((page) => page.cursor),
    ['1712345678000', 'opaque-token', '', ''],
  );
});

test('cc-c1: numeric cursors need exact integers while strings stay opaque', async () => {
  // Use wire text to preserve both the overflow and the exact int64 digits.
  for (const [raw, expected] of [
    ['1.5', ''],
    ['1e309', ''],
    ['1e30', ''],
    ['"1.5"', '1.5'],
    ['"Infinity"', 'Infinity'],
    ['9007199254740991', '9007199254740991'],
    ['9007199254740993', '9007199254740993'],
  ] as const) {
    const body =
      '{"data":{"videos":[],"has_more":true,"cursor":' + raw + '},"error":{"code":"ok"}}';
    const stub = scriptFetch([
      new Response(body, { headers: { 'content-type': 'application/json' } }),
    ]);
    const page = await withFetch(stub, async () => listVideos(apiCtx(), {}));
    assert.equal(page.cursor, expected, raw);
    assert.equal(page.hasMore, true);
  }
});

test('cc-c2: an empty page with has_more true is legal, not an error', async () => {
  const stub = scriptFetch([ttEnvelope({ cursor: 5, has_more: true })]);
  const page = await withFetch(stub, async () => listVideos(apiCtx(), {}));

  assert.deepEqual(page, { videos: [], cursor: '5', hasMore: true });
});

test('has_more is true only when TikTok says so literally', async () => {
  const stub = scriptFetch([
    ttEnvelope({ videos: [], has_more: 'true' }),
    ttEnvelope({ videos: [] }),
  ]);
  const pages = await withFetch(stub, async () => [
    await listVideos(apiCtx(), {}),
    await listVideos(apiCtx(), {}),
  ]);

  assert.deepEqual(
    pages.map((page) => page.hasMore),
    [false, false],
  );
});

test('a videos member that is not an array reads as an upstream shape change', async () => {
  const stub = scriptFetch([ttEnvelope({ videos: { id: '1' }, has_more: false })]);
  await withFetch(stub, async () => {
    await assert.rejects(listVideos(apiCtx(), {}), (error: unknown) => {
      assert.ok(isTikTokError(error));
      assert.equal(error.code, 'upstream_error');
      assert.ok(error.message.includes('/v2/video/list/'));
      assert.ok(error.message.includes('videos array'));
      return true;
    });
  });
});

for (const [label, element] of [
  ['null', null],
  ['a string', 'v1'],
  ['an object without an id', { title: 'no id' }],
  ['an object with a numeric id', { id: 42 }],
  ['an object with an empty id', { id: '' }],
  ['an object with a whitespace-only id', { id: ' \t ' }],
] as const) {
  test(`a videos element that is ${label} reads as an upstream shape change`, async () => {
    const stub = scriptFetch([
      ttEnvelope({ videos: [{ id: 'v1' }, element], has_more: false }),
    ]);
    await withFetch(stub, async () => {
      await assert.rejects(listVideos(apiCtx(), {}), (error: unknown) => {
        assert.ok(isTikTokError(error));
        assert.equal(error.code, 'upstream_error');
        assert.ok(error.message.includes('/v2/video/list/'));
        assert.ok(error.message.includes('videos[].id'));
        return true;
      });
    });
  });
}

for (const value of [null, '123', 1.25, 8_640_000_000_001]) {
  test(`rejects invalid creation time ${JSON.stringify(value)} before analytics`, async () => {
    const page = { videos: [{ id: 'v1', create_time: value }] };
    const stub = scriptFetch([ttEnvelope(page), ttEnvelope(page)]);
    await withFetch(stub, async () => {
      for (const request of [
        () => listVideos(apiCtx(), {}),
        () => queryVideos(apiCtx(), ['v1']),
      ]) {
        await assert.rejects(request(), (error: unknown) => {
          assert.ok(isTikTokError(error));
          assert.equal(error.code, 'upstream_error');
          assert.ok(error.message.includes('videos[].create_time'));
          return true;
        });
      }
    });
  });
}

test('preserves both Unix epoch zero and an absent creation time', async () => {
  const videos = [{ id: 'v1', create_time: 0 }, { id: 'v2' }];
  const stub = scriptFetch([ttEnvelope({ videos })]);
  const page = await withFetch(stub, async () => listVideos(apiCtx(), {}));
  assert.deepEqual(page.videos, videos);
});

test('an undocumented field name fails locally, before any request', async () => {
  const stub = scriptFetch([]);
  await withFetch(stub, async () => {
    await assert.rejects(
      listVideos(apiCtx(), { fields: ['title', 'view_kount'] }),
      (error: unknown) => {
        assert.ok(isTikTokError(error));
        assert.equal(error.kind, 'validation');
        assert.equal(error.code, 'invalid_params');
        assert.ok(error.message.includes("'view_kount'"));
        return true;
      },
    );
    await assert.rejects(listVideos(apiCtx(), { fields: [] }), (error: unknown) => {
      assert.ok(isTikTokError(error));
      assert.equal(error.code, 'invalid_params');
      assert.ok(error.message.includes('at least one video field'));
      return true;
    });
  });
  assert.equal(stub.calls.length, 0);
});

test('every advertised video field is accepted by the request path', async () => {
  const stub = scriptFetch([ttEnvelope({ videos: [], has_more: false })]);
  await withFetch(stub, async () => listVideos(apiCtx(), { fields: VIDEO_FIELDS }));

  assert.deepEqual(fieldsOf(stub.calls[0]), [...VIDEO_FIELDS]);
});

// ---------------------------------------------------------------------------
// queryVideos
// ---------------------------------------------------------------------------

test('queryVideos filters by id and returns what TikTok sent', async () => {
  const stub = scriptFetch([
    ttEnvelope({ videos: [{ id: 'v1', title: 'one' }, { id: 'v2' }] }),
  ]);
  const result = await withFetch(stub, async () =>
    queryVideos(apiCtx(), ['v1', 'v2'], { fields: ['id', 'title'] }),
  );

  assert.equal(new URL(stub.calls[0]?.url ?? '').pathname, '/v2/video/query/');
  assert.deepEqual(bodyOf(stub.calls[0]), { filters: { video_ids: ['v1', 'v2'] } });
  assert.deepEqual(result.videos, [{ id: 'v1', title: 'one' }, { id: 'v2' }]);
  assert.deepEqual(result.missingIds, []);
});

for (const extra of ['unexpected-row', 'returned-row']) {
  test(`cc-c7: query rejects a mismatched response with ${extra}`, async () => {
    const videos = [{ id: 'returned-row' }, { id: extra }];
    const stub = scriptFetch([ttEnvelope({ videos })]);
    await withFetch(stub, async () => {
      await assert.rejects(
        queryVideos(apiCtx(), ['requested-row', 'returned-row']),
        (error: unknown) => {
          assert.ok(isTikTokError(error));
          assert.equal(error.code, 'upstream_error');
          assert.match(error.message, /unique subset of requested video ids/);
          assert.ok(!error.message.includes(extra));
          return true;
        },
      );
    });
    assert.equal(stub.calls.length, 1);
  });
}

test('cc-c7: a reordered subset preserves response order and request-order gaps', async () => {
  const videos = [{ id: 'v4' }, { id: 'v2' }];
  const stub = scriptFetch([ttEnvelope({ videos })]);
  const result = await withFetch(stub, async () =>
    queryVideos(apiCtx(), ['v1', 'v2', 'v3', 'v4']),
  );
  assert.deepEqual(result, { videos, missingIds: ['v1', 'v3'] });
});

test('cc-c7: ids TikTok omits are reported back rather than silently dropped', async () => {
  const stub = scriptFetch([ttEnvelope({ videos: [{ id: 'v2' }] })]);
  const result = await withFetch(stub, async () =>
    queryVideos(apiCtx(), ['v1', 'v2', 'v3']),
  );

  assert.deepEqual(result.missingIds, ['v1', 'v3']);
  assert.deepEqual(
    result.videos.map((video) => video.id),
    ['v2'],
  );
});

test('cc-c6: more than 20 ids is a local rejection that says how to split', async () => {
  const stub = scriptFetch([]);
  const ids = Array.from({ length: MAX_QUERY_IDS + 1 }, (_unused, i) => `v${String(i)}`);

  await withFetch(stub, async () => {
    await assert.rejects(queryVideos(apiCtx(), ids), (error: unknown) => {
      assert.ok(isTikTokError(error));
      assert.equal(error.kind, 'validation');
      assert.equal(error.code, 'invalid_params');
      assert.ok(error.message.includes('21 ids were requested'));
      assert.ok(error.message.includes('batches of 20'));
      return true;
    });
  });
  assert.equal(stub.calls.length, 0);
});

test('exactly 20 ids is accepted — the cap is inclusive', async () => {
  const stub = scriptFetch([ttEnvelope({ videos: [] })]);
  const ids = Array.from({ length: MAX_QUERY_IDS }, (_unused, i) => `v${String(i)}`);
  const result = await withFetch(stub, async () => queryVideos(apiCtx(), ids));

  assert.equal(stub.calls.length, 1);
  assert.deepEqual(result.missingIds, ids);
});

test('an empty or blank id list fails locally', async () => {
  const stub = scriptFetch([]);
  await withFetch(stub, async () => {
    await assert.rejects(queryVideos(apiCtx(), []), (error: unknown) => {
      assert.ok(isTikTokError(error));
      assert.ok(error.message.includes('at least one video id'));
      return true;
    });
    await assert.rejects(queryVideos(apiCtx(), ['v1', '   ']), (error: unknown) => {
      assert.ok(isTikTokError(error));
      assert.ok(error.message.includes('must not be empty'));
      return true;
    });
    await assert.rejects(
      queryVideos(apiCtx(), ['v1'], { fields: ['nope'] }),
      (error: unknown) => {
        assert.ok(isTikTokError(error));
        assert.equal(error.code, 'invalid_params');
        return true;
      },
    );
  });
  assert.equal(stub.calls.length, 0);
});

test('a missing videos member on query is an empty answer, not a crash', async () => {
  const stub = scriptFetch([ttEnvelope({})]);
  const result = await withFetch(stub, async () => queryVideos(apiCtx(), ['v1']));

  assert.deepEqual(result, { videos: [], missingIds: ['v1'] });
});

for (const element of [{ title: 'no id' }, { id: '' }, { id: '   ' }]) {
  test(`query rejects an unusable video id in ${JSON.stringify(element)}`, async () => {
    // Without the check, `missingIds` would be computed against an unusable id and
    // report a video TikTok did return as missing.
    const stub = scriptFetch([ttEnvelope({ videos: [element] })]);
    await withFetch(stub, async () => {
      await assert.rejects(queryVideos(apiCtx(), ['v1']), (error: unknown) => {
        assert.ok(isTikTokError(error));
        assert.equal(error.code, 'upstream_error');
        assert.ok(error.message.includes('/v2/video/query/'));
        assert.ok(error.message.includes('videos[].id'));
        return true;
      });
    });
  });
}

test('an already-aborted signal stops the query at the transport', async () => {
  const stub = scriptFetch([ttEnvelope({ videos: [] })]);
  const controller = new AbortController();
  controller.abort(new Error('caller went away'));

  await withFetch(stub, async () => {
    await assert.rejects(
      queryVideos(apiCtx(), ['v1'], { signal: controller.signal }),
      /caller went away|abort/i,
    );
  });
});
