import assert from 'node:assert/strict';
import test from 'node:test';

import { ESLint } from 'eslint';

import { REPO_ROOT } from '../scripts/lib/repo.js';

test('tools and commands cannot call the HTTP client directly', async () => {
  const eslint = new ESLint({ cwd: REPO_ROOT });
  // Lint in memory at real module paths so TypeScript resolves .js specifiers.
  async function violations(filePath: string, source: string) {
    const [result] = await eslint.lintText(source, { filePath });
    assert.ok(result);
    assert.equal(result.fatalErrorCount, 0);
    return result.messages
      .map((message) => message.ruleId)
      .filter(
        (id) => id === 'import-x/no-restricted-paths' || id === 'no-restricted-imports',
      )
      .sort();
  }
  const both = ['import-x/no-restricted-paths', 'no-restricted-imports'];
  const tools = 'src/tools/user.ts';
  assert.deepEqual(
    await violations(
      'src/cli/login.ts',
      "import { exchangeCode } from '../core/oauth/authorization.js';",
    ),
    ['import-x/no-restricted-paths'],
  );
  for (const path of [tools, 'src/cli/login.ts']) {
    assert.deepEqual(
      await violations(path, "import { ttRequest } from '../core/http.js';"),
      both,
    );
    assert.deepEqual(
      await violations(path, "import { getUserInfo } from '../api/user.js';"),
      [],
    );
  }
  for (const path of [
    '../core/oauth.js',
    '../core/oauth/authorization.js',
    '../cli/index.js',
    '../runtime.js',
  ]) {
    assert.deepEqual(await violations(tools, "import '" + path + "';"), both);
  }
  assert.deepEqual(
    await violations(
      'src/cli/login.ts',
      "import {exchangeCode} from '../core/oauth.js';",
    ),
    [],
  );
});
