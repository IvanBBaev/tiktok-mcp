import assert from 'node:assert/strict';
import test from 'node:test';

import { contractProblems, renderReport } from '../scripts/contracts-sync.js';

test('a change to an exported field changes the contract snapshot', () => {
  const report = (type: string) =>
    renderReport(
      new Map([
        ['src/mcp/define.ts', 'export interface ToolCtx { confirm?: ' + type + ' }'],
      ]),
    );
  assert.notEqual(report('ConsentAsk'), report('never'));
  assert.match(report('ConsentAsk'), /confirm\?: ConsentAsk/);
});

test('the signature report ignores comments, line endings and enumeration order', () => {
  const original = new Map([
    ['src/a.ts', 'export type A = number;'],
    ['src/b.ts', 'export type B = A;'],
  ]);
  const changed = new Map([...original].reverse());
  changed.set('src/b.ts', '/** Updated docs. */\r\nexport type B = A;\r\n');
  assert.equal(renderReport(original), renderReport(changed));
  changed.delete('src/a.ts');
  assert.notEqual(renderReport(original), renderReport(changed));
});

test('the contract guide rejects stale links and duplicate signatures', () => {
  const doc = '[ConsentAsk](api-report/README.md#src-mcp-consent)';
  assert.deepEqual(contractProblems(doc, ['src/mcp/consent.ts']), []);
  assert.equal(contractProblems(doc, []).length, 1);
  for (const line of [
    'interface Foo {}',
    'export type Foo<T> = T',
    'export declare interface Foo extends Bar {}',
  ]) {
    assert.equal(contractProblems(line, []).length, 1);
  }
});
