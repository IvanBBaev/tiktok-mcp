import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import {
  takePublishToken,
  peekPublishBucket,
  publishRateLimits,
} from '../src/mcp/plan.js';
import { silentLogger } from '../src/core/log.js';
import { buildServerRuntime } from '../src/runtime.js';
import { baselineEnv, fsSandbox, mockClock } from './helpers.js';

test('concurrent calls for the same profile keep credentials and refresh history runtime-local', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const clock = mockClock();
  const env = baselineEnv();
  const build = (name: string) =>
    buildServerRuntime(
      {
        ...env,
        TT_ENV_FILE: join(box.dir, name),
        TT_ACCESS_TOKEN: env['TT_ACCESS_TOKEN'] + name,
        TT_OPEN_ID: env['TT_OPEN_ID'] + name,
      },
      { clock, logger: silentLogger },
    );
  const { runtime: first } = await build('first');
  const { runtime: second } = await build('second');
  const a = await first.createContext('DEFAULT');
  const b = await second.createContext('DEFAULT');
  const [left, right] = await Promise.all([a.getAccessToken(), b.getAccessToken()]);
  assert.equal(left, env['TT_ACCESS_TOKEN'] + 'first');
  assert.equal(right, env['TT_ACCESS_TOKEN'] + 'second');
  const cache = first.state.oauth;
  assert.equal(cache.current('DEFAULT')?.accessToken, left);
  assert.equal(second.state.oauth.current('DEFAULT')?.accessToken, right);
  cache.markSpent('DEFAULT', 'spent');
  assert.equal(second.state.oauth.spent('DEFAULT'), undefined);
  assert.equal(JSON.stringify(cache), '{}');
  cache.forget('DEFAULT');
  assert.equal(cache.current('DEFAULT'), undefined);
  assert.equal(second.state.oauth.current('DEFAULT')?.accessToken, right);
});

test('API contexts share the configured host cap across profiles of one runtime', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const env = {
    ...baselineEnv(),
    TT_ENV_FILE: join(box.dir, '.env'),
    TT_MAX_CONCURRENT: '2',
  };
  const { runtime } = await buildServerRuntime(env);
  const other = await buildServerRuntime(env);
  const api = await runtime.createContext('DEFAULT');
  const brand = await runtime.createContext('BRAND');
  assert.equal(api.concurrency.limit, 2);
  assert.equal(api.concurrency.slots, runtime.state.hostSlots);
  assert.equal(brand.concurrency.slots, api.concurrency.slots);
  assert.notEqual(
    (await other.runtime.createContext('DEFAULT')).concurrency.slots,
    api.concurrency.slots,
  );
});

test('runtimes using the same profile have separate batch plans and publish budgets', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const env = {
    ...baselineEnv(),
    TT_ENV_FILE: join(box.dir, '.env'),
    TT_PUBLISH_RPM: '1',
  };
  const clock = mockClock();
  const startup = await buildServerRuntime(env, { clock, logger: silentLogger });
  const other = await buildServerRuntime(env, { clock, logger: silentLogger });
  assert.notEqual(startup.runtime.state.itemPlans, other.runtime.state.itemPlans);
  const one = publishRateLimits(startup.runtime.settings);
  assert.ok(takePublishToken(startup.runtime.state, 'DEFAULT', clock, one).ok);
  assert.equal(
    peekPublishBucket(startup.runtime.state, 'DEFAULT', clock, one).tokens_available,
    0,
  );
  assert.equal(
    peekPublishBucket(other.runtime.state, 'DEFAULT', clock, one).tokens_available,
    1,
  );
});

test('runtime reloads credentials while keeping process overrides and the original policy', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const path = join(box.dir, '.env');
  const write = (scope: string) =>
    writeFile(path, 'TT_SCOPES=' + scope + '\nTT_WRITE_MODE=apply\n');
  await write('video.list');
  const env = baselineEnv();
  delete env['TT_SCOPES'];
  const clock = mockClock();
  const startup = await buildServerRuntime(
    { ...env, TT_ENV_FILE: path, TT_WRITE_MODE: 'deny' },
    {
      clock,
      logger: silentLogger,
      writeMode: 'plan',
    },
  );
  assert.equal(startup.settings.writeMode, 'deny');
  assert.equal(startup.runtime.settings.writeMode, 'plan');
  const api = await startup.runtime.createContext('DEFAULT');
  assert.equal(api.clock, clock);
  assert.equal(api.settings, startup.runtime.settings);
  assert.equal(startup.runtime.log, silentLogger);
  assert.deepEqual((await startup.runtime.profiles())[0]?.scopes, ['video.list']);
  await write('video.publish');
  assert.deepEqual((await startup.runtime.profiles())[0]?.scopes, ['video.publish']);
});

test('listing degrades on store errors while the watcher and queue report them', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const env = { TT_ENV_FILE: join(box.dir, '.env') };
  const server = await buildServerRuntime(env);
  const queue = await buildServerRuntime(env, { writeMode: 'plan' });
  await mkdir(env.TT_ENV_FILE);
  assert.deepEqual(await server.runtime.profiles(), []);
  await assert.rejects(server.readProfiles());
  await assert.rejects(queue.runtime.profiles());
});

test('only diagnostics can inspect an invalid configuration without a runtime', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const env = { TT_ENV_FILE: join(box.dir, '.env'), TT_WRITE_MODE: 'unsupported' };
  await assert.rejects(buildServerRuntime(env), /TT_WRITE_MODE/);
  const result = await buildServerRuntime(env, { diagnostic: true });
  assert.ok('settingsError' in result);
  assert.equal(result.runtime, undefined);
  assert.equal(result.settings, undefined);
  assert.match(String(result.settingsError), /TT_WRITE_MODE/);
});

test('all entry paths use the process proxy policy and the configured DNS switch', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const path = join(box.dir, '.env');
  // Node only reads process proxy flags. A file overlay must not disable pinning.
  await writeFile(path, 'NODE_USE_ENV_PROXY=1\nHTTPS_PROXY=http://proxy.example\n');
  const env = { TT_ENV_FILE: path };
  for (const startup of [
    await buildServerRuntime(env),
    await buildServerRuntime(env, { writeMode: 'plan' }),
    await buildServerRuntime(env, { diagnostic: true }),
  ]) {
    assert.ok(startup.runtime);
    assert.equal(
      typeof (await startup.runtime.createContext('DEFAULT')).lookup,
      'function',
    );
  }
  for (const override of [
    { TT_DNS_PIN: '0' },
    { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.example' },
  ]) {
    const startup = await buildServerRuntime({ ...env, ...override });
    assert.equal((await startup.runtime.createContext('DEFAULT')).lookup, undefined);
  }
});
