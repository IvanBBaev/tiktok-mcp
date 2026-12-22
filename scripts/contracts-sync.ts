import { mkdir, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import ts from 'typescript';

import { readRepoText, repoPath, syncFile } from './lib/repo.js';

const REPORT = 'docs/api-report/README.md';

// Enumerate live sources instead of build/ so an incremental build cannot
// resurrect a removed module. A missing declaration must fail the gate.
async function modules(dir: string): Promise<string[]> {
  const entries = await readdir(repoPath(dir), { recursive: true, withFileTypes: true });
  return entries
    .filter(
      (entry) =>
        entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts'),
    )
    .map((entry) =>
      relative(repoPath(), join(entry.parentPath, entry.name)).split(sep).join('/'),
    );
}

export function anchor(path: string): string {
  return path.replace(/\.ts$/u, '').replaceAll('/', '-');
}

/** Keep referenced local types and imports together with the exports. */
export function renderReport(declarations: ReadonlyMap<string, string>): string {
  const printer = ts.createPrinter({
    removeComments: true,
    newLine: ts.NewLineKind.LineFeed,
  });
  const lines = [
    '# TypeScript module signatures',
    '',
    'Generated from compiler declarations. Run `npm run build` and `npm run sync:write` to update.',
    'See [module contracts](../CONTRACTS.md) for behavioral guarantees.',
  ];
  for (const path of [...declarations.keys()].sort()) {
    const source = ts.createSourceFile(
      path.replace(/\.ts$/u, '.d.ts'),
      declarations.get(path) ?? '',
      ts.ScriptTarget.Latest,
    );
    const signature = printer.printFile(source).trim();
    lines.push(
      '',
      '## ' + anchor(path),
      '',
      '[`' + path + '`](../../' + path + ')',
      '',
      '```ts',
      signature,
      '```',
    );
  }
  return lines.join('\n') + '\n';
}

export function contractProblems(doc: string, paths: readonly string[]): string[] {
  const problems: string[] = [];
  const anchors = new Set(paths.map(anchor));
  for (const match of doc.matchAll(/\]\(api-report\/README\.md#([^)]+)\)/gu)) {
    if (!anchors.has(match[1] ?? '')) problems.push('unknown signature link ' + match[1]);
  }
  if (
    /^\s*(?:export\s+)?(?:declare\s+)?(?:interface|type)\s+\w+\s*(?:[<{=]|extends\b)/mu.test(
      doc,
    )
  )
    problems.push('move handwritten type declarations to the source module');
  return problems;
}

export async function syncContracts(check: boolean): Promise<boolean> {
  const paths = [
    ...(await modules('src')),
    'test/helpers.ts',
    ...(await modules('test/harness')),
  ];
  const declarations = new Map<string, string>();
  for (const path of paths) {
    declarations.set(
      path,
      await readRepoText('build/' + path.replace(/\.ts$/u, '.d.ts')),
    );
  }
  const problems = contractProblems(await readRepoText('docs/CONTRACTS.md'), paths);
  if (!check) await mkdir(repoPath('docs/api-report'), { recursive: true });
  const result = await syncFile(REPORT, renderReport(declarations), check);
  if (check && result.drifted)
    problems.push(REPORT + ' is stale. Run npm run build and npm run sync:write.');
  for (const problem of problems)
    process.stderr.write('contracts-sync: ' + problem + '\n');
  return problems.length === 0;
}
