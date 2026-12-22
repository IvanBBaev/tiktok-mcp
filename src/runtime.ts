import { RuntimeState } from './core/runtime-state.js';
import { lookup as dnsLookup } from 'node:dns';

import { createApiContext } from './api/context.js';
import { systemClock, type Clock } from './core/clock.js';
import {
  overlayEnvFile,
  readEnvFile,
  resolveEnvFilePath,
  type EnvFileSnapshot,
} from './core/config.js';
import { outboundLookup, type LookupFn } from './core/http.js';
import { createLogger, type Logger } from './core/log.js';
import { loadSettings, type Settings } from './core/settings.js';
import { readCredentialProfiles } from './mcp/lifecycle.js';
import type { ServerRuntime } from './mcp/server.js';

// The process entry imports this module only after checking Node's version.
// The command router keeps the individual CLI implementations lazy.
export type { LookupFn };
export { isCliInvocation, packageVersion, runCli } from './cli/index.js';

interface RuntimeOptions {
  platform?: NodeJS.Platform;
  clock?: Clock;
  logger?: Logger;
  lookup?: LookupFn;
}

interface Startup {
  envFilePath: string;
  snapshot: EnvFileSnapshot;
  env: NodeJS.ProcessEnv;
  clock: Clock;
  log: Logger;
}

interface Ready extends Startup {
  /** The operator's policy, even when the queue forces preview then apply. */
  settings: Settings;
  runtime: ServerRuntime;
  lookup: LookupFn | undefined;
  readProfiles: ServerRuntime['profiles'];
}

interface Invalid extends Startup {
  settings: undefined;
  settingsError: unknown;
  runtime: undefined;
}

export function buildServerRuntime(
  processEnv: NodeJS.ProcessEnv,
  opts: RuntimeOptions & { diagnostic: true },
): Promise<Ready | Invalid>;
export function buildServerRuntime(
  processEnv: NodeJS.ProcessEnv,
  opts?: RuntimeOptions & { writeMode?: 'plan' },
): Promise<Ready>;
export async function buildServerRuntime(
  processEnv: NodeJS.ProcessEnv,
  opts: RuntimeOptions & { diagnostic?: true; writeMode?: 'plan' } = {},
): Promise<Ready | Invalid> {
  const envFilePath = resolveEnvFilePath(processEnv, opts.platform ?? process.platform);
  const snapshot = await readEnvFile(envFilePath);
  const env = overlayEnvFile(processEnv, snapshot);
  const clock = opts.clock ?? systemClock;
  const startup = { envFilePath, snapshot, env, clock };
  let settings: Settings;
  try {
    settings = loadSettings(env);
  } catch (settingsError) {
    // Doctor must still report independent local checks on a malformed config.
    if (!opts.diagnostic) throw settingsError;
    return {
      ...startup,
      log: opts.logger ?? createLogger({ level: 'warn', clock }),
      settings: undefined,
      settingsError,
      runtime: undefined,
    };
  }
  const log = opts.logger ?? createLogger({ level: settings.logLevel, clock });
  const lookup = outboundLookup(settings.dnsPin, processEnv, opts.lookup ?? dnsLookup);
  const effective =
    opts.writeMode === undefined ? settings : { ...settings, writeMode: opts.writeMode };
  // Always overlay live credentials. Capturing the startup overlay here would
  // let its stale tokens mask login, rotation or revocation in another process.
  const readProfiles = () => readCredentialProfiles({ envFilePath, env: processEnv });
  const state = new RuntimeState();
  const runtime: ServerRuntime = {
    state,
    settings: effective,
    log,
    // Listings hide unavailable credentials. The watcher and queue must see
    // file errors so they can report them to the operator.
    profiles:
      opts.writeMode === 'plan' ? readProfiles : () => readProfiles().catch(() => []),
    createContext: (profile) =>
      Promise.resolve(
        createApiContext({
          hostSlots: state.hostSlots,
          oauth: state.oauth,
          profile,
          settings: effective,
          log,
          clock,
          env: processEnv,
          ...(lookup === undefined ? {} : { lookup }),
        }),
      ),
  };
  return { ...startup, settings, log, runtime, readProfiles, lookup };
}
