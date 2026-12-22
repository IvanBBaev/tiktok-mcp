import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type RequestId,
} from '@modelcontextprotocol/sdk/types.js';
import type { Clock } from '../core/clock.js';
import type { McpServerHandle } from './server.js';

/** JSON-RPC code for a request refused during the stdio drain (as http.ts's). */
const SHUTTING_DOWN = -32000;

/**
 * Serve over stdio. stdout carries JSON-RPC frames and nothing else (CC-G3):
 * logs go to stderr, and `no-console` keeps a stray `console.log` from ever
 * being written.
 */
export async function connectStdio(handle: McpServerHandle): Promise<StdioSession> {
  const transport = new StdioServerTransport();
  await handle.server.connect(transport);
  return { transport, drain: trackStdioCalls(transport) };
}

/** A connected stdio transport and the drain its shutdown awaits. */
export interface StdioSession {
  readonly transport: StdioServerTransport;
  /**
   * Resolve once every request received so far has been answered (or
   * cancelled), once `budgetMs` has passed on `clock`, or once `signal` aborts
   * (the client went away) — whichever is first. From the first call on, a new
   * request is refused with a JSON-RPC error instead of started, as the HTTP
   * transport answers 503 while draining. Closing the server aborts every
   * handler's signal, so a publish mid-upload would otherwise be cut into an
   * ambiguous attempt by a plain restart.
   */
  drain(budgetMs: number, clock: Clock, signal?: AbortSignal): Promise<void>;
}

/**
 * Count requests from arrival to answer, as the HTTP transport does for its
 * graceful close. Wrapped after `connect`, because the SDK installs its own
 * `onmessage` there; a cancellation settles its request, which gets no answer.
 * Counted per id: a client that reuses an id still in flight breaks JSON-RPC,
 * but the first answer must not let the drain end under the second call.
 */
function trackStdioCalls(transport: StdioServerTransport): StdioSession['drain'] {
  const open = new Map<RequestId, number>();
  let draining = false;
  let onIdle: (() => void) | undefined;
  const settle = (id: RequestId | undefined, all: boolean): void => {
    if (id === undefined) return;
    const count = open.get(id);
    if (count === undefined) return;
    if (!all && count > 1) {
      open.set(id, count - 1);
      return;
    }
    open.delete(id);
    if (open.size === 0) onIdle?.();
  };
  // `Server.connect` installs the SDK's handler before this wrapper goes on.
  const receive = transport.onmessage as NonNullable<typeof transport.onmessage>;
  const send = transport.send.bind(transport);
  transport.onmessage = (message) => {
    if (isJSONRPCRequest(message)) {
      if (draining) {
        void send({
          jsonrpc: '2.0',
          id: message.id,
          error: {
            code: SHUTTING_DOWN,
            message: 'Service Unavailable: the server is shutting down',
          },
        }).catch(() => undefined);
        return;
      }
      open.set(message.id, (open.get(message.id) ?? 0) + 1);
    } else if (
      isJSONRPCNotification(message) &&
      message.method === 'notifications/cancelled'
    ) {
      // The SDK aborts every handler it holds under that id, so all of them go.
      settle(message.params?.['requestId'] as RequestId | undefined, true);
    }
    receive(message);
  };
  transport.send = (message) => {
    if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message))
      settle(message.id, false);
    return send(message);
  };

  return async (budgetMs, clock, signal) => {
    draining = true;
    if (open.size === 0 || signal?.aborted === true) return;
    const timer = new AbortController();
    const idle = new Promise<void>((resolve) => {
      onIdle = resolve;
      signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    await Promise.race([
      idle,
      clock.sleep(budgetMs, timer.signal).catch(() => undefined),
    ]);
    timer.abort();
    onIdle = undefined;
  };
}
