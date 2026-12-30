import type { Logger } from '../core/log.js';
import type { ToolCtx } from './define.js';

/** Progress reporter bound to the client's token, or `undefined` when it sent none. */
export function progressReporter(
  token: string | number | undefined,
  send: (notification: {
    method: 'notifications/progress';
    params: { progressToken: string | number; progress: number; total?: number };
  }) => Promise<void>,
  log: Pick<Logger, 'debug'>,
): ToolCtx['progress'] {
  if (token === undefined) return undefined;
  // Transport errors can include the rejected frame. Do not copy its
  // contents or the progress token to the diagnostic log.
  const dropped = (): void => log.debug('progress notification failed');
  return (done: number, total: number): void => {
    try {
      void send({
        method: 'notifications/progress',
        params: { progressToken: token, progress: Math.min(done, total), total },
      }).catch(dropped);
    } catch {
      // A transport may fail before it can return a notification promise.
      dropped();
    }
  };
}
