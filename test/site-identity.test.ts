import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { asRecord, repoPath } from '../scripts/lib/repo.js';

const source = (file: string) => readFile(repoPath(file), 'utf8');

test('documentation and its share card use the project palette and system fonts', async () => {
  for (const file of [
    'index.html',
    'privacy.html',
    'terms.html',
    'assets/styles.css',
    'assets/app.js',
    'assets/og-banner.svg',
  ]) {
    const body = await source('site/' + file);
    assert.doesNotMatch(
      body,
      /00f2ea|ff0050|fonts\.(?:googleapis|gstatic)|Google Fonts|@font-face/i,
      file,
    );
    if (file.endsWith('.html')) {
      assert.match(body, /MCP server for TikTok <small>\(unofficial\)<\/small>/, file);
    }
  }
});

test('VS Code uses the same unofficial label for the extension, provider and server', async () => {
  const pkg = asRecord(JSON.parse(await source('extension/package.json')));
  const name = pkg?.['displayName'];
  assert.equal(name, 'MCP Server for TikTok (Unofficial)');
  const providers = asRecord(pkg?.['contributes'])?.['mcpServerDefinitionProviders'];
  assert.ok(Array.isArray(providers));
  assert.equal(asRecord(providers[0])?.['label'], name);
  const extension = await source('extension/src/extension.ts');
  assert.ok(extension.includes('McpStdioServerDefinition(' + JSON.stringify(name)));
});
