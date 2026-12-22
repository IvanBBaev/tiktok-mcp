import { spawn } from 'node:child_process';
import type { CliDeps } from './index.js';

// ---------------------------------------------------------------------------
// browser
// ---------------------------------------------------------------------------

/** The platform's "open this URL" command. Split out so it is testable. */
export function browserCommand(
  url: string,
  platform: NodeJS.Platform,
): { command: string; args: string[] } {
  if (platform === 'darwin') return { command: 'open', args: [url] };
  // Not `cmd /c start`: cmd.exe reads every `&` in the authorize URL as a
  // command separator, so the browser would get the URL cut at the first
  // parameter. The URL protocol handler takes it as one argument, no shell.
  if (platform === 'win32') {
    return { command: 'rundll32', args: ['url.dll,FileProtocolHandler', url] };
  }
  return { command: 'xdg-open', args: [url] };
}

/**
 * Start a command and resolve as soon as it is running, never waiting for it.
 *
 * The half of the browser seam's default that does not need a browser: an opener
 * is a spawn whose exit nobody waits for, which is decidable against any command
 * at all — the suite starts `process.execPath` for the resolving path and a name
 * that does not exist for the rejecting one. `unref` is what lets the CLI exit
 * while the opener is still starting, and `stdio: 'ignore'` keeps the opener's
 * chatter off the CLI's own streams.
 */
export async function spawnDetached(opener: {
  readonly command: string;
  readonly args: readonly string[];
}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(opener.command, [...opener.args], {
      stdio: 'ignore',
      detached: false,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

/**
 * Fire-and-forget browser open; a failure is never fatal to the login.
 *
 * Production seam default: the seam is `CliDeps.openBrowser`
 * (`cli/index.ts:110`), the substitution is {@link openBrowserOf}, and every
 * test that gets that far injects a replacement (`test/login.test.ts:171`, and
 * `:1251` for the one that builds its `deps` by hand), because running the real
 * one would open a browser window on the machine running the suite. Every other
 * part is tested on its own — which command a platform opens with is
 * {@link browserCommand}, starting one is {@link spawnDetached}, choosing
 * between injected and default is {@link openBrowserOf} — so what is excluded
 * here is the binding of the one to the other on the real `process.platform`.
 */
/* c8 ignore next -- production seam default, replaced by injection in every test (test/login.test.ts:171). */
export const defaultOpenBrowser = (url: string): Promise<void> =>
  spawnDetached(browserCommand(url, process.platform));

/**
 * The opener in force: the injected one, or {@link defaultOpenBrowser}.
 *
 * Same split as {@link promptOf}, for the same reason: inline, the fallback arm
 * could only be covered by opening a real browser window on the machine running
 * the suite; returned, it is an identity a test can assert against.
 */
export function openBrowserOf(deps: CliDeps): (url: string) => Promise<void> {
  return deps.openBrowser ?? defaultOpenBrowser;
}
