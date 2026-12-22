import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli } from '../../src/cli/index.js';
import { planJournal, planWebhooks } from '../../src/cli/purge-logs.js';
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

test('purge requires an explicit preview and exactly one valid scope', async (t) => {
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
