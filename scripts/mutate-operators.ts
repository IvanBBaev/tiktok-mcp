// Manual operator mutation probe. Every child gets a fresh module graph.
// No source, build output or installed package is rewritten.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const target = new URL('../src/mcp/plan-store.js', import.meta.url);
const suite = new URL('../test/plan-store.test.js', import.meta.url);
const source = readFileSync(target, 'utf8');
const tree = ts.createSourceFile(target.pathname, source, ts.ScriptTarget.Latest, true);
const swaps = new Map([
  ['===', '!=='],
  ['!==', '==='],
  ['>=', '>'],
  ['>', '>='],
  ['<', '<='],
  ['<=', '<'],
  ['&&', '||'],
  ['||', '&&'],
]);
const changes: { start: number; end: number; replacement: string }[] = [];
function visit(node: ts.Node): void {
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken;
    const replacement = swaps.get(op.getText(tree));
    if (replacement) changes.push({ start: op.getStart(tree), end: op.end, replacement });
  }
  ts.forEachChild(node, visit);
}
visit(tree);

if (process.argv[2] !== undefined) {
  const change = changes[Number(process.argv[2])];
  registerHooks({
    load(url, context, nextLoad) {
      if (url !== target.href) return nextLoad(url, context);
      const code = change
        ? source.slice(0, change.start) + change.replacement + source.slice(change.end)
        : source;
      process.stderr.write('target loaded\n');
      return { format: 'module', source: code, shortCircuit: true };
    },
  });
  await import(suite.href);
} else {
  let killed = 0;
  let timedOut = 0;
  if (!changes.length) throw new Error('No operators found');
  for (let i = -1; i < changes.length; i++) {
    const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), String(i)], {
      encoding: 'utf8',
      timeout: 5000,
      killSignal: 'SIGKILL',
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: undefined },
    });
    if (
      i >= 0 &&
      run.error &&
      'code' in run.error &&
      run.error.code === 'ETIMEDOUT' &&
      run.stderr.includes('target loaded')
    ) {
      const { start } = changes[i]!;
      console.log('timeout at line', tree.getLineAndCharacterOfPosition(start).line + 1);
      timedOut++;
      continue;
    }
    if (
      run.error ||
      run.signal ||
      !run.stderr.includes('target loaded') ||
      !/tests [1-9]/.test(run.stdout) ||
      (run.status !== 0 && !/fail [1-9]/.test(run.stdout))
    ) {
      throw new Error(
        `Invalid test run at index ${i}: ${run.error?.message ?? run.signal ?? run.status}`,
      );
    }
    if (i === -1 && run.status !== 0) throw new Error('Baseline failed');
    if (run.status !== 0) killed++;
    else if (i >= 0) {
      const { start, end, replacement } = changes[i]!;
      const { line, character } = tree.getLineAndCharacterOfPosition(start);
      console.log(
        `survived ${line + 1}:${character + 1} ${source.slice(start, end)} -> ${replacement}`,
      );
    }
  }
  console.log(
    `${target.pathname}: ${killed}/${changes.length} killed, ${timedOut} timed out`,
  );
}
