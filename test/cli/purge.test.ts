import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { link, mkdir, utimes, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli } from '../../src/cli/index.js';
import { inspectLock, applyChanges, readLocal } from '../../src/cli/purge-files.js';
import { planJournal, planWebhooks } from '../../src/cli/purge-logs.js';
import { systemClock } from '../../src/core/clock.js';
import { fsSandbox } from '../helpers.js';

async function run(path: string, ...args: string[]) {
  let out = '';
  let err = '';
  const code = await runCli(['purge', ...args], {
    env: { TT_ENV_FILE: path, TT_PROFILE_EXTERNAL_SCOPES: 'external' },
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
  });
  return { code, out, err };
}

const intent = (profile: string) =>
  JSON.stringify({
    v: 1,
    type: 'intent',
    attempt_id: profile,
    ts: 'today',
    tool: 'demo',
    profile,
    open_id: 'private-id',
    plan_id: '',
    payload_digest: 'hash',
    title_excerpt: 'private-caption',
    source: 'PULL_FROM_URL',
    mode: 'plan',
  });
const event = (digest: string, profile?: string) =>
  JSON.stringify({
    v: 1,
    received_at: 'today',
    digest,
    event: 'post.publish.complete',
    create_time: 123,
    user_openid: 'private-id',
    profile,
    content: {},
  });
const entry = (profile: string) => ({
  schedule_id: profile,
  tool: 'demo',
  profile,
  open_id: 'private-id',
  payload_digest: 'hash',
  title_excerpt: 'private-caption',
  run_at: 'tomorrow',
  created_at: 'today',
  updated_at: 'today',
  args: {},
  status: 'pending',
});
const outcome = (attempt_id: string) =>
  JSON.stringify({
    v: 1,
    type: 'outcome',
    ts: 'today',
    attempt_id,
    result: 'ok',
  });

test('purge requires an explicit mode and exactly one valid scope', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const file = join(box.dir, 'local.env');
  for (const args of [
    [],
    ['--all'],
    ['--profile', '--dry-run', 'work'],
    ['--dry-run'],
    ['--dry-run', '--all', '--profile', 'work'],
    ['--profile', 'bad-name', '--dry-run'],
    ['--dry-run', '--all', '--dry-run'],
  ]) {
    const result = await run(file, ...args);
    assert.equal(result.code, EXIT_USAGE);
    assert.match(result.err, /Usage:/);
    assert.equal(result.out, '');
  }
  for (const flag of ['--help', '-h']) {
    const help = await run(file, flag);
    assert.equal(help.code, EXIT_OK);
    assert.match(help.out, /--dry-run/);
  }
  const empty = await run(file, '--all', '--dry-run');
  assert.equal(empty.code, EXIT_OK);
  assert.match(empty.out, /Journal attempts: 0/);
  assert.deepEqual(await readdir(box.dir), []);
});

test('preview filters both generations and leaves all local data byte-identical', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const files = new Map([
    [
      'local.env',
      'TT_SCOPES=private-scope\ntt_profile_work_scopes=private-scope\nTT_PROFILE_WORK_OPEN_ID=private-id\nOTHER=private-value\n',
    ],
    ['journal.ndjson.1', intent('Work')],
    [
      'journal.ndjson',
      [outcome('Work'), intent('DEFAULT'), outcome('orphan')].join('\n'),
    ],
    ['webhooks.ndjson.1', event('a', 'WORK')],
    [
      'webhooks.ndjson',
      [event('a', 'WORK'), event('b', 'DEFAULT'), event('c')].join('\n'),
    ],
    [
      'schedule.json',
      JSON.stringify({ v: 1, entries: [entry('work'), entry('DEFAULT')] }),
    ],
  ]);
  for (const [name, body] of files)
    await writeFile(join(box.dir, name), body, { mode: 0o600 });
  const file = join(box.dir, 'local.env');
  const one = await run(file, '--dry-run', '--profile', ' work ');
  const all = await run(file, '--all', '--dry-run');
  for (const result of [one, all]) {
    assert.equal(result.code, EXIT_OK, result.err + result.out);
    assert.doesNotMatch(result.out, /private-|external|work/i);
    assert.match(result.out, /Unattributed journal outcomes across both generations: 1/);
  }
  assert.match(one.out, /Journal records: 2\nWebhook deliveries: 2/);
  assert.match(all.out, /Journal records: 4\nWebhook deliveries: 4/);
  assert.match(
    one.out,
    /Local credential assignments: 2\nJournal attempts: 1\nSchedule entries: 1\nDistinct webhook events: 1/,
  );
  assert.match(
    all.out,
    /Local credential assignments: 3\nJournal attempts: 2\nSchedule entries: 2\nDistinct webhook events: 3/,
  );
  for (const [name, body] of files)
    assert.equal(await readFile(join(box.dir, name), 'utf8'), body);
  assert.deepEqual((await readdir(box.dir)).sort(), [...files.keys()].sort());
});

test('incomplete previews fail without disclosing file contents', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const file = join(box.dir, 'local.env');
  const journal = join(box.dir, 'journal.ndjson');
  const check = () => run(file, '--dry-run', '--all');
  await writeFile(journal, 'private-line');
  const partial = await check();
  assert.equal(partial.code, EXIT_FAILURE);
  assert.match(partial.out, /Unreadable log lines across both generations: 1/);
  assert.doesNotMatch(partial.out, /private-line/);
  await writeFile(journal, [intent('WORK'), intent('WORK')].join('\n'));
  assert.equal((await check()).code, EXIT_FAILURE);
  assert.equal((await run(journal, '--dry-run', '--all')).code, EXIT_FAILURE);
  await mkdir(join(box.dir, 'schedule.json'));
  const failed = await check();
  assert.equal(failed.code, EXIT_FAILURE);
  assert.match(failed.err, /Nothing was changed/);
  assert.equal(failed.out, '');
});

test('profile selection preserves raw lines and matches outcomes across rotation', () => {
  const header = '{"v":1,"type":"header","created_by":"test"}\r\n';
  const keep = '  ' + intent('BRAND').replace(/\}$/u, ',"future":true}') + '\r\n';
  const orphan = outcome('absent');
  const files = {
    rotated: header + keep + intent('work') + '\n',
    active: outcome('work') + '\n\n' + outcome('BRAND') + '\r\n' + orphan,
  };
  const selected = planJournal(files, ' Work ');
  assert.equal(selected.selected, 2);
  assert.equal(selected.orphaned, 1);
  assert.deepEqual(selected.retained, {
    rotated: header + keep,
    active: '\n' + outcome('BRAND') + '\r\n' + orphan,
  });
  assert.deepEqual(planJournal(files).retained, { rotated: header, active: '\n' });
  assert.equal(planJournal(files, 'missing').selected, 0);
  assert.throws(() => planJournal({ ...files, active: intent('work') }), /Ambiguous/);
});

test('delivery selection preserves nonmatching and unassigned events', () => {
  const unknown = event('unassigned');
  const keep = event('b', 'BRAND');
  const delivery = event('a', 'work');
  const files = { rotated: delivery + '\r\n' + keep, active: unknown + '\n' + delivery };
  const selected = planWebhooks(files, 'WORK');
  assert.equal(selected.distinct, 1);
  assert.equal(selected.selected, 2);
  assert.deepEqual(selected.retained, { rotated: keep, active: unknown + '\n' });
  assert.deepEqual(planWebhooks(files).retained, { rotated: '', active: '' });
});

test('malformed lines prevent rewriting either generation, even for an unrelated profile', () => {
  const files = { rotated: '{}\n', active: '{"torn":' };
  for (const plan of [planJournal, planWebhooks]) {
    const report = plan(files, 'WORK');
    assert.equal(report.skipped, 2);
    assert.equal(report.retained, undefined);
  }
});

test('a preview refuses invalid UTF-8 rather than replacing bytes', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const path = join(box.dir, 'webhooks.ndjson.1');
  const bytes = Buffer.from([0xff, 0x0a]);
  await writeFile(path, bytes);
  const result = await run(join(box.dir, 'local.env'), '--dry-run', '--all');
  assert.equal(result.code, EXIT_FAILURE);
  assert.equal(result.out, '');
  assert.deepEqual(await readFile(path), bytes);
});

test('offline profile purge removes only selected data and can be repeated', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const path = (name: string) => join(box.dir, name);
  const credentials = path('local.env');
  const unrelated = '# retain\r\nUNRELATED=value\r\nTT_SCOPES=private-scope';
  await writeFile(
    credentials,
    'export tt_profile_work_scopes=first\r\nTT_PROFILE_WORK_SCOPES=second\n' + unrelated,
    { mode: 0o600 },
  );
  const queue = path('schedule.json');
  await writeFile(
    queue,
    JSON.stringify({ v: 1, extra: 42, entries: [entry('WORK'), entry('DEFAULT')] }),
  );
  await writeFile(path('journal.ndjson.1'), intent('WORK') + '\n' + intent('DEFAULT'));
  await writeFile(path('journal.ndjson'), outcome('WORK') + '\n' + outcome('orphan'));
  await writeFile(path('webhooks.ndjson.1'), event('a', 'WORK'));
  await writeFile(
    path('webhooks.ndjson'),
    event('a', 'WORK') + '\n' + event('unassigned'),
  );
  await writeFile(path('keep.txt'), 'unrelated');
  const apply = () => run(credentials, '--profile', 'work', '--apply');
  const result = await apply();
  assert.equal(result.code, EXIT_OK, result.err);
  assert.match(result.out, /Updated credential file/);
  assert.match(result.out, /Removed webhooks\.ndjson\.1/);
  assert.match(result.out, /Local credential assignments: 2/);
  assert.doesNotMatch(result.out, /private-|unrelated|first|second/);
  assert.equal(await readFile(credentials, 'utf8'), unrelated);
  assert.deepEqual(JSON.parse(await readFile(queue, 'utf8')), {
    v: 1,
    extra: 42,
    entries: [entry('DEFAULT')],
  });
  assert.equal(await readFile(path('journal.ndjson.1'), 'utf8'), intent('DEFAULT'));
  assert.equal(await readFile(path('journal.ndjson'), 'utf8'), outcome('orphan'));
  assert.equal(await readFile(path('webhooks.ndjson'), 'utf8'), event('unassigned'));
  assert.equal(await readFile(path('keep.txt'), 'utf8'), 'unrelated');
  assert.match((await apply()).out, /No matching local data/);
  assert.deepEqual((await readdir(box.dir)).sort(), [
    'journal.ndjson',
    'journal.ndjson.1',
    'keep.txt',
    'local.env',
    'schedule.json',
    'webhooks.ndjson',
  ]);
});

test('apply all removes token-only files and both generations with no lock or temporary files left', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const file = join(box.dir, 'local.env');
  await writeFile(file, 'TT_OPEN_ID=private-id\nTT_PROFILE_WORK_SCOPES=private-scope');
  await writeFile(
    join(box.dir, 'schedule.json'),
    JSON.stringify({ v: 1, entries: [entry('WORK')] }),
  );
  await writeFile(join(box.dir, 'journal.ndjson.1'), intent('WORK'));
  await writeFile(join(box.dir, 'journal.ndjson'), outcome('WORK'));
  await writeFile(join(box.dir, 'webhooks.ndjson.1'), event('a', 'WORK'));
  await writeFile(join(box.dir, 'webhooks.ndjson'), event('b'));
  const result = await run(file, '--apply', '--all');
  assert.equal(result.code, EXIT_OK, result.err);
  assert.equal(result.out.match(/^Removed /gmu)?.length, 6);
  assert.deepEqual(await readdir(box.dir), []);
  assert.equal((await run(file, '--all', '--apply')).code, EXIT_OK);
});

test('unsafe scopes, invalid logs, running jobs and busy locks leave data untouched', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const file = join(box.dir, 'local.env');
  const queue = join(box.dir, 'schedule.json');
  const journal = join(box.dir, 'journal.ndjson');
  const original = 'TT_SCOPES=private-scope';
  await writeFile(file, original);
  const apply = () => run(file, '--apply', '--all');
  assert.equal((await run(file, '--apply', '--dry-run', '--all')).code, EXIT_USAGE);
  await writeFile(journal, '{torn');
  assert.equal((await apply()).code, EXIT_FAILURE);
  await writeFile(journal, intent('WORK'));
  await writeFile(
    queue,
    JSON.stringify({ v: 1, entries: [{ ...entry('WORK'), status: 'running' }] }),
  );
  assert.match((await apply()).err, /running jobs/);
  const waiting = JSON.stringify({ v: 1, entries: [entry('WORK')] });
  await writeFile(queue, waiting);
  await mkdir(queue + '.lock');
  assert.equal((await apply()).code, EXIT_FAILURE);
  assert.equal(await readFile(file, 'utf8'), original);
  assert.equal(await readFile(queue, 'utf8'), waiting);
  assert.equal(await readFile(journal, 'utf8'), intent('WORK'));
  assert.deepEqual((await readdir(box.dir)).sort(), [
    'journal.ndjson',
    'local.env',
    'schedule.json',
    'schedule.json.lock',
  ]);
});

test('cleanup refuses linked credentials and files changed after selection', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const file = join(box.dir, 'local.env');
  await writeFile(file, 'TT_SCOPES=first');
  const before = await readLocal(file, 'credentials');
  await writeFile(file, 'TT_SCOPES=updated');
  await assert.rejects(
    applyChanges([before], [{ file: before, replacement: '' }], [file], () =>
      assert.fail(),
    ),
    /changed/,
  );
  await link(file, join(box.dir, 'second.env'));
  assert.equal((await run(file, '--all', '--apply')).code, EXIT_FAILURE);
  assert.equal(await readFile(file, 'utf8'), 'TT_SCOPES=updated');
});

test('a late conflict reports only completed files and cleans up the private temporary file', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const a = join(box.dir, 'one');
  const b = join(box.dir, 'two');
  await writeFile(a, 'first');
  await writeFile(b, 'second');
  const first = await readLocal(a, 'first');
  const second = await readLocal(b, 'second');
  const done: string[] = [];
  await assert.rejects(
    applyChanges(
      [first, second],
      [
        { file: first, replacement: 'updated' },
        { file: second, replacement: 'retained' },
      ],
      [a],
      (message) => {
        done.push(message);
        writeFileSync(b, 'changed');
      },
    ),
    /changed/,
  );
  assert.deepEqual(done, ['Updated first']);
  assert.equal(await readFile(b, 'utf8'), 'changed');
  assert.deepEqual((await readdir(box.dir)).sort(), ['one', 'two']);
});

test('only full offline cleanup reclaims stale locks, even with no other data left', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const file = join(box.dir, 'local.env');
  const locks = [
    file + '.lock',
    join(box.dir, 'schedule.json.lock'),
    join(box.dir, 'journal.ndjson.lock'),
  ];
  for (const path of locks) {
    await mkdir(path);
    if (path === file + '.lock') {
      await writeFile(
        join(path, 'holder.json'),
        JSON.stringify({
          pid: 42,
          hostname: 'local',
          createdAt: '2000-01-01T00:00:00Z',
          token: '00000000-0000-4000-8000-000000000000',
        }),
      );
    }
    await utimes(path, 1000000000, 1000000000);
  }
  const preview = await run(file, '--dry-run', '--all');
  assert.match(preview.out, /Stale writer locks: 3/);
  assert.equal((await run(file, '--apply', '--profile', 'DEFAULT')).code, EXIT_FAILURE);
  assert.equal((await readdir(box.dir)).length, 3);
  const applied = await run(file, '--all', '--apply');
  assert.equal(applied.code, EXIT_OK, applied.err);
  assert.equal(applied.out.match(/^Reclaimed stale /gmu)?.length, 3);
  assert.deepEqual(await readdir(box.dir), []);
});

test('unrecognized stale lock contents are never removed', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const file = join(box.dir, 'local.env');
  const lock = file + '.lock';
  await mkdir(lock);
  const holder = join(lock, 'holder.json');
  await writeFile(holder, '{}');
  await utimes(lock, 1000000000, 1000000000);
  assert.equal((await run(file, '--all', '--apply')).code, EXIT_FAILURE);
  await writeFile(join(lock, 'keep'), 'private-data');
  await utimes(lock, 1000000000, 1000000000);
  assert.equal((await run(file, '--all', '--apply')).code, EXIT_FAILURE);
  assert.equal(await readFile(join(lock, 'keep'), 'utf8'), 'private-data');
});

test('a lock that changed after preview is preserved', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const file = join(box.dir, 'local.env');
  const lock = file + '.lock';
  await mkdir(lock);
  await utimes(lock, 1000000000, 1000000000);
  const prior = await inspectLock(file, 'credentials', 1000000100000, 15000);
  assert.ok(prior && prior !== 'busy');
  await utimes(lock, 1000000001, 1000000001);
  await assert.rejects(
    applyChanges([], [], [file], () => assert.fail(), new Map([[file, prior]])),
    /Lock changed/,
  );
  assert.deepEqual(await readdir(lock), []);
});

test('a configured credential lock threshold protects an older active writer', async (t) => {
  const box = await fsSandbox();
  t.after(() => box.cleanup());
  const file = join(box.dir, 'local.env');
  const lock = file + '.lock';
  await writeFile(file, 'TT_ENV_LOCK_STALE_MS=3600000\nTT_SCOPES=keep');
  await mkdir(lock);
  const touched = new Date(systemClock.now() - 60000);
  await utimes(lock, touched, touched);
  const result = await run(file, '--all', '--apply');
  assert.equal(result.code, EXIT_FAILURE);
  assert.match(result.out, /Busy writer locks: 1/);
  assert.deepEqual(await readdir(lock), []);
  assert.match(await readFile(file, 'utf8'), /TT_SCOPES=keep/);
});
