import { isUtf8 } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import { withEnvLock } from '../core/env-lock.js';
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
): Promise<void> {
  if (!changes.length) return;
  async function locked(index: number): Promise<void> {
    const path = locks[index];
    if (path !== undefined) {
      await withEnvLock(path, () => locked(index + 1), {
        waitMs: 0,
        staleMs: Number.MAX_SAFE_INTEGER,
        logger: silentLogger,
      });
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
