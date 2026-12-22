import { isUtf8 } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { lstat, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { envLockDir, withEnvLock } from '../core/env-lock.js';
import { systemClock } from '../core/clock.js';
import { silentLogger } from '../core/log.js';

export interface LocalFile {
  path: string;
  label: string;
  text: string | undefined;
}

export interface Change {
  file: LocalFile;
  /** An empty replacement removes the file. */
  replacement: string;
}

export async function readLocal(path: string, label: string): Promise<LocalFile> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1)
      throw new Error('Expected a private regular file');
    const bytes = await readFile(path);
    if (!isUtf8(bytes)) throw new Error('Invalid local file encoding');
    return { path, label, text: bytes.toString('utf8') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { path, label, text: undefined };
    throw error;
  }
}

async function unchanged(file: LocalFile): Promise<void> {
  const current = await readLocal(file.path, file.label);
  if (current.text !== file.text) throw new Error('Local data changed');
}

async function replace({ file, replacement }: Change) {
  if (replacement.length === 0) {
    await unchanged(file);
    await unlink(file.path);
    return;
  }
  const temp = file.path + '.' + randomBytes(12).toString('hex') + '.tmp';
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(replacement);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await unchanged(file);
    await rename(temp, file.path);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

export interface StaleLock {
  label: string;
  staleMs: number;
  identity: string;
}

/** Reject arbitrary directories before the lock protocol can reclaim them. */
export async function inspectLock(
  path: string,
  label: string,
  now: number,
  staleMs: number,
): Promise<StaleLock | 'busy' | undefined> {
  const dir = envLockDir(path);
  const info = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!info) return undefined;
  if (!info.isDirectory()) throw new Error('Expected a writer lock directory');
  if (now - info.mtimeMs <= staleMs) return 'busy';
  const names = await readdir(dir);
  let owner = '';
  if (names.length) {
    if (names.length !== 1 || names[0] !== 'holder.json')
      throw new Error('Unrecognized lock contents');
    const holder = await readLocal(join(dir, 'holder.json'), label);
    const record = JSON.parse(holder.text ?? '') as Record<string, unknown>;
    if (
      !Number.isInteger(record['pid']) ||
      typeof record['hostname'] !== 'string' ||
      typeof record['createdAt'] !== 'string' ||
      typeof record['token'] !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        record['token'],
      ) ||
      Object.keys(record).length !== 4
    )
      throw new Error('Unrecognized lock holder');
    owner = record['token'];
  }
  return {
    label,
    staleMs,
    identity: [info.dev, info.ino, info.birthtimeMs, info.mtimeMs, owner].join(':'),
  };
}

/**
 * The caller stops all writers first. Journal appends and webhook writes
 * can bypass locks. Recheck every input under the existing writer locks and
 * again just before replacing each file. A later failure is resumable.
 */
export async function applyChanges(
  files: readonly LocalFile[],
  changes: readonly Change[],
  locks: readonly string[],
  completed: (message: string) => void,
  stale: ReadonlyMap<string, StaleLock> = new Map(),
): Promise<void> {
  if (!changes.length && !stale.size) return;
  async function locked(index: number): Promise<void> {
    const path = locks[index];
    if (path !== undefined) {
      const prior = stale.get(path);
      if (prior) {
        const current = await inspectLock(
          path,
          prior.label,
          systemClock.now(),
          prior.staleMs,
        );
        if (!current || current === 'busy' || current.identity !== prior.identity)
          throw new Error('Lock changed');
      }
      await withEnvLock(
        path,
        () => {
          if (prior) completed('Reclaimed stale ' + prior.label + ' lock');
          return locked(index + 1);
        },
        {
          waitMs: 0,
          staleMs: prior?.staleMs ?? Number.MAX_SAFE_INTEGER,
          logger: silentLogger,
        },
      );
      return;
    }
    await Promise.all(files.map(unchanged));
    for (const change of changes) {
      await replace(change);
      completed((change.replacement ? 'Updated ' : 'Removed ') + change.file.label);
    }
  }
  await locked(0);
}
