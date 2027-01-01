/**
 * `src/api/user.ts` — `GET /v2/user/info/`.
 *
 * The module is thin on purpose, so the tests are about the two things that are
 * not: `fields` is a required query parameter and is validated locally against
 * the documented vocabulary (a typo must not cost a round trip), and a 200 that
 * omits the `user` object is an upstream shape change rather than a crash.
 *
 * `USER_FIELD_SCOPES` is the map the tool layer uses to drop ungrantable fields
 * before the request, so its completeness is asserted here rather than assumed.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createApiContext, type ApiContext } from '../src/api/context.js';
import { getUserInfo, USER_FIELD_SCOPES, USER_FIELDS } from '../src/api/user.js';
import { isTikTokError } from '../src/core/errors.js';
import { createLogger } from '../src/core/log.js';
import { loadSettings } from '../src/core/settings.js';
import { baselineEnv, mockClock, scriptFetch, ttEnvelope, withFetch } from './helpers.js';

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

test('getUserInfo sends the requested fields verbatim and returns the user object', async () => {
  const stub = scriptFetch([
    ttEnvelope({ user: { open_id: 'open-id-1', display_name: 'Ada' } }),
  ]);
  const user = await withFetch(stub, async () =>
    getUserInfo(apiCtx(), ['open_id', 'display_name']),
  );

  assert.deepEqual(user, { open_id: 'open-id-1', display_name: 'Ada' });
  assert.equal(stub.calls[0]?.method, 'GET');
  assert.equal(
    stub.calls[0]?.url,
    'https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name',
  );
  // A GET carries no body — `core/http` rejects one outright.
  assert.equal(stub.calls[0]?.body, undefined);
});

test('an empty field list fails locally, before any request', async () => {
  const stub = scriptFetch([]);
  await withFetch(stub, async () => {
    await assert.rejects(getUserInfo(apiCtx(), []), (error: unknown) => {
      assert.ok(isTikTokError(error));
      assert.equal(error.kind, 'validation');
      assert.equal(error.code, 'invalid_params');
      assert.ok(error.message.includes('No request was sent to TikTok.'));
      return true;
    });
  });
  assert.equal(stub.calls.length, 0);
});

test('an undocumented field name fails locally and names the vocabulary', async () => {
  const stub = scriptFetch([]);
  await withFetch(stub, async () => {
    await assert.rejects(
      getUserInfo(apiCtx(), ['open_id', 'follower_kount']),
      (error: unknown) => {
        assert.ok(isTikTokError(error));
        assert.equal(error.code, 'invalid_params');
        assert.ok(error.message.includes("'follower_kount'"));
        assert.ok(error.message.includes('video_count'));
        return true;
      },
    );
  });
  assert.equal(stub.calls.length, 0);
});

test('an inherited property name is not a documented field', async () => {
  // `in` would find these on Object.prototype and let them through to TikTok.
  for (const field of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const stub = scriptFetch([]);
    await withFetch(stub, async () => {
      await assert.rejects(
        getUserInfo(apiCtx(), ['open_id', field]),
        (error: unknown) => {
          assert.ok(isTikTokError(error));
          assert.equal(error.code, 'invalid_params');
          assert.ok(error.message.includes(`'${field}' is not a documented user field`));
          return true;
        },
      );
    });
    assert.equal(stub.calls.length, 0, `${field} must not reach the network`);
  }
});

test('a 200 without the user object reads as an upstream shape change', async () => {
  const stub = scriptFetch([ttEnvelope({})]);
  await withFetch(stub, async () => {
    await assert.rejects(getUserInfo(apiCtx(), ['open_id']), (error: unknown) => {
      assert.ok(isTikTokError(error));
      assert.equal(error.kind, 'api');
      assert.equal(error.code, 'upstream_error');
      assert.ok(error.message.includes('user object'));
      return true;
    });
  });
});

test('a 200 whose user is null reads as the same upstream shape change', async () => {
  // JSON can say "no user" as an absent key or as null; neither is a user, and
  // null must not be handed back to a caller that dereferences it.
  const stub = scriptFetch([ttEnvelope({ user: null })]);
  await withFetch(stub, async () => {
    await assert.rejects(getUserInfo(apiCtx(), ['open_id']), (error: unknown) => {
      assert.ok(isTikTokError(error));
      assert.equal(error.kind, 'api');
      assert.equal(error.code, 'upstream_error');
      assert.ok(error.message.includes('user object'));
      return true;
    });
  });
});

test('malformed user results fail before rendering or masking the identifier', async () => {
  for (const user of ['unexpected', false, 0, [], { open_id: null }, { open_id: 7 }]) {
    const stub = scriptFetch([ttEnvelope({ user })]);
    await withFetch(stub, async () => {
      await assert.rejects(getUserInfo(apiCtx(), ['open_id']), (error: unknown) => {
        assert.ok(isTikTokError(error));
        assert.equal(error.kind, 'api');
        assert.equal(error.code, 'upstream_error');
        assert.equal(error.retryable, false);
        assert.doesNotMatch(error.message, /unexpected/);
        return true;
      });
    });
    assert.equal(stub.calls.length, 1);
  }
});

test('cc-c9: a malformed selected value fails without quoting its contents', async () => {
  for (const [field, value] of [
    ['display_name', { name: 'private-marker' }],
    ['profile_deep_link', ['private-marker']],
    ['is_verified', 'false'],
    ['follower_count', 'private-marker'],
    ['following_count', null],
    ['likes_count', false],
    ['video_count', {}],
    ['follower_count', -1],
    ['following_count', 0.5],
    ['likes_count', Number.MAX_SAFE_INTEGER + 1],
    ['video_count', -2],
  ] as const) {
    const stub = scriptFetch([ttEnvelope({ user: { [field]: value } })]);
    await withFetch(stub, async () => {
      await assert.rejects(getUserInfo(apiCtx(), [field]), (error: unknown) => {
        assert.ok(isTikTokError(error));
        assert.equal(error.code, 'upstream_error');
        assert.equal(error.retryable, false);
        assert.ok(error.message.includes(`user.${field}`));
        assert.doesNotMatch(error.message, /private-marker/);
        return true;
      });
    });
    assert.equal(stub.calls.length, 1);
  }
});

test('cc-c9: an underflowed profile count stays invalid only when selected', async () => {
  const body =
    '{"data":{"user":{"follower_count":1e-400,"video_count":1.0e1}},' +
    '"error":{"code":"ok"}}';
  const reply = () =>
    new Response(body, { headers: { 'content-type': 'application/json' } });
  const stub = scriptFetch([reply(), reply()]);
  await withFetch(stub, async () => {
    await assert.rejects(getUserInfo(apiCtx(), ['follower_count']), {
      code: 'upstream_error',
      message: /user\.follower_count/,
    });
    const user = await getUserInfo(apiCtx(), ['video_count']);
    assert.equal(user.video_count, 10);
  });
});

test('cc-c9: omitted fields, false and zero survive malformed extras', async () => {
  const user = { is_verified: false, video_count: 0, likes_count: 'extra' };
  const stub = scriptFetch([ttEnvelope({ user })]);
  const result = await withFetch(stub, async () =>
    getUserInfo(apiCtx(), ['is_verified', 'video_count', 'username']),
  );
  assert.equal(result.is_verified, false);
  assert.equal(result.video_count, 0);
  assert.equal(result.username, undefined);
});

test('cc-c9: keep exact profile counts and ignore invalid unselected counters', async () => {
  const user = {
    follower_count: Number.MAX_SAFE_INTEGER,
    following_count: 0,
    likes_count: -1,
    video_count: 1.5,
  };
  const stub = scriptFetch([ttEnvelope({ user })]);
  const result = await withFetch(stub, async () =>
    getUserInfo(apiCtx(), ['follower_count', 'following_count']),
  );
  assert.equal(result.follower_count, Number.MAX_SAFE_INTEGER);
  assert.equal(result.following_count, 0);
});

test('a user object can omit an unrequested identifier', async () => {
  const user = { display_name: 'Example' };
  const stub = scriptFetch([ttEnvelope({ user })]);
  const result = await withFetch(stub, async () =>
    getUserInfo(apiCtx(), ['display_name']),
  );
  assert.deepEqual(result, user);
});

test('an already-aborted signal stops the call at the transport', async () => {
  const stub = scriptFetch([ttEnvelope({ user: { open_id: 'x' } })]);
  const controller = new AbortController();
  controller.abort(new Error('caller went away'));

  await withFetch(stub, async () => {
    await assert.rejects(
      getUserInfo(apiCtx(), ['open_id'], { signal: controller.signal }),
      /caller went away|abort/i,
    );
  });
});

test('every documented field maps to a scope, and the map has no extras', () => {
  const mapped = Object.keys(USER_FIELD_SCOPES);
  assert.deepEqual([...mapped].sort(), [...USER_FIELDS].sort());
  for (const field of USER_FIELDS) {
    const scope = USER_FIELD_SCOPES[field];
    assert.ok(
      ['user.info.basic', 'user.info.profile', 'user.info.stats'].includes(scope),
      `${field} maps to an unknown scope: ${scope}`,
    );
  }
});
