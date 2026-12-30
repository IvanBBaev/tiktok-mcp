import assert from 'node:assert/strict';
import test from 'node:test';

import { progressReporter } from '../src/mcp/progress.js';

test('skip calls without a token and keep a numeric zero token', async () => {
  const sent: unknown[] = [];
  const send = (frame: unknown): Promise<void> => {
    sent.push(frame);
    return Promise.resolve();
  };
  const log = { debug: () => assert.fail('unexpected progress failure') };
  assert.equal(progressReporter(undefined, send, log), undefined);
  const report = progressReporter(0, send, log);
  assert.ok(report);
  report(4, 3);
  await Promise.resolve();
  assert.deepEqual(sent, [
    {
      method: 'notifications/progress',
      params: { progressToken: 0, progress: 3, total: 3 },
    },
  ]);
});

test('a failed notification cannot stop the next one or log the failed frame', async () => {
  const logs: unknown[] = [];
  const seen: number[] = [];
  let converted = false;
  const refusal = Object.assign(new Error('synthetic progress failure'), {
    toString(): string {
      converted = true;
      return 'synthetic rejected frame';
    },
  });
  const report = progressReporter(
    'example',
    ({ params }) => {
      seen.push(params.progress);
      if (params.progress === 1) throw refusal;
      if (params.progress === 2) return Promise.reject(refusal);
      return Promise.resolve();
    },
    { debug: (message, fields) => logs.push([message, fields]) },
  );
  assert.ok(report);
  for (const step of [1, 2, 3]) report(step, 3);
  await Promise.resolve();
  assert.deepEqual(seen, [1, 2, 3]);
  assert.equal(converted, false);
  assert.deepEqual(logs, [
    ['progress notification failed', undefined],
    ['progress notification failed', undefined],
  ]);
});
