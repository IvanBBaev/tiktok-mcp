import type { Logger } from '../../core/log.js';

export type ChunkObserver = (chunkIndex: number, totalChunks: number) => unknown;

/** Progress is advisory. Neither a thrown nor a rejected notification
 * changes a receipt, delays the next range, or exposes transport details. */
export function chunkReporter(
  options: { onProgress?: ChunkObserver },
  total: number,
  log: Pick<Logger, 'debug'>,
): (index: number) => void {
  const dropped = (): void => log.debug('video progress notification failed');
  return (index) => {
    try {
      const result = options.onProgress?.(index, total);
      if (
        (result !== null && typeof result === 'object') ||
        typeof result === 'function'
      ) {
        void Promise.resolve(result).catch(dropped);
      }
    } catch {
      dropped();
    }
  };
}
