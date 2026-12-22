// Manual operator mutation probe. Every child gets a fresh module graph.
// No source, build output or installed package is rewritten.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const name = process.argv[2] ?? 'plan-store';
const modules = {
  'plan-store': ['mcp/plan-store', 'plan-store'],
  oauth: ['core/oauth', 'oauth'],
  upload: ['api/upload', 'api-upload-plan', 'api-upload'],
  'http-retry': ['core/http/retry', 'http'],
  'http-errors': ['core/http/errors', 'http'],
  'http-helpers': ['core/http/helpers', 'http'],
  'http-envelope': ['core/http/envelope', 'http'],
  'http-index': ['core/http/index', 'http', 'embed'],
  'http-transport': ['core/http/transport', 'http', 'embed'],
  'http-egress': ['core/http/egress', 'http', 'embed'],
  'http-dns': ['core/http/dns', 'http', 'dns-pin'],
} as const;
if (!Object.hasOwn(modules, name))
  throw new Error('Expected one of ' + Object.keys(modules).join(', '));
const [modulePath, ...suites] = modules[name as keyof typeof modules];
const target = new URL(`../src/${modulePath}.js`, import.meta.url);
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

if (process.argv[3] !== undefined) {
  const index = Number(process.argv[3]);
  const change = changes[index];
  if (index !== -1 && !change) throw new Error('Invalid mutation index');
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
  await Promise.all(
    suites.map(
      (suite) => import(new URL(`../test/${suite}.test.js`, import.meta.url).href),
    ),
  );
} else {
  let killed = 0;
  let timedOut = 0;
  if (!changes.length) throw new Error('No operators found');
  for (let i = -1; i < changes.length; i++) {
    const run = runSuite(i);
    if (
      i >= 0 &&
      run.error &&
      'code' in run.error &&
      run.error.code === 'ETIMEDOUT' &&
      run.stderr.includes('target loaded')
    ) {
      const { start } = changes[i]!;
      const position = tree.getLineAndCharacterOfPosition(start);
      console.log(
        `timeout at ${position.line + 1}:${position.character + 1}, failed tests before timeout: ${run.stdout.match(/^not ok /gm)?.length ?? 0}`,
      );
      timedOut++;
      continue;
    }
    if (
      run.error ||
      run.signal ||
      !run.stderr.includes('target loaded') ||
      !/^# tests [1-9]/m.test(run.stdout) ||
      (run.status !== 0 && !/^# fail [1-9]/m.test(run.stdout))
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

// A timed-out process cannot run its own fixture cleanup.
function runSuite(index: number) {
  const sandbox = mkdtempSync(join(tmpdir(), 'operator-probe-'));
  try {
    return spawnSync(
      process.execPath,
      ['--test-reporter=tap', fileURLToPath(import.meta.url), name, String(index)],
      {
        encoding: 'utf8',
        timeout: 5000,
        killSignal: 'SIGKILL',
        // Fixtures supply their own settings. Never inherit TikTok credentials.
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TMPDIR: sandbox,
          TEMP: sandbox,
          TMP: sandbox,
          NO_COLOR: '1',
        },
      },
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}
