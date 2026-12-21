import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

import type { Logger } from '@workspace/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  runtimeApiAt,
  serveInvocations,
  type Invocation,
} from './lambda.runtime-api.js';

const spyLogger = (): Logger => {
  const logger: Logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  return logger;
};

interface Delivery {
  requestId: string;
  attemptId: string;
}

interface Post {
  path: string;
  attemptId: string | undefined;
}

/**
 * A stand-in for the Lambda Runtime API: `/next` hands out `deliveries` in
 * order, then holds the call open as Lambda does between invocations; the
 * answers and failure reports get the statuses given, turn by turn.
 */
const fakeLambda = async (options: {
  deliveries: Delivery[];
  responseStatuses: number[];
  errorStatus: number;
}) => {
  const posts: Post[] = [];
  const held: ServerResponse[] = [];
  let turn = 0;
  let answers = 0;
  const refusal = JSON.stringify({
    errorMessage: 'Invalid state transition',
    errorType: 'InvalidStateTransition',
  });
  const server = createServer(
    (request: IncomingMessage, response: ServerResponse) => {
      const path = request.url ?? '';
      if (path.endsWith('/next')) {
        const delivery = options.deliveries[turn++];
        if (!delivery) {
          held.push(response);
          return;
        }
        response.writeHead(200, {
          'lambda-runtime-aws-request-id': delivery.requestId,
          'lambda-runtime-invocation-id': delivery.attemptId,
          'lambda-runtime-deadline-ms': String(Date.now() + 60_000),
          'content-type': 'application/json',
        });
        response.end(JSON.stringify({ rawPath: '/mcp' }));
        return;
      }
      const header = request.headers['lambda-runtime-invocation-id'];
      posts.push({
        path,
        attemptId: Array.isArray(header) ? header[0] : header,
      });
      const status = path.endsWith('/response')
        ? (options.responseStatuses[answers++] ?? 202)
        : options.errorStatus;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(status === 202 ? '{"status":"OK"}' : refusal);
    }
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    address: `127.0.0.1:${port}`,
    posts,
    close: () =>
      new Promise<void>((resolve) => {
        for (const response of held) response.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

class Exited extends Error {
  constructor(readonly code: number) {
    super(`exited with ${code}`);
  }
}

/** Serves invocations from the fake until the runtime exits or a second passes. */
const serve = async (lambda: Awaited<ReturnType<typeof fakeLambda>>) => {
  const logger = spyLogger();
  const api = runtimeApiAt(lambda.address);
  const handled: Invocation[] = [];
  const handle = vi.fn(async (invocation: Invocation) => {
    handled.push(invocation);
    await api.respond(invocation, JSON.stringify({ statusCode: 200 }));
  });
  const exit = vi.fn((code: number): never => {
    throw new Exited(code);
  });
  const serving = serveInvocations(api, handle, logger, exit).catch(
    (error: unknown) => error
  );
  const outcome = await Promise.race([
    serving,
    new Promise((resolve) => setTimeout(() => resolve('still serving'), 1_000)),
  ]);
  return { outcome, handled, exit, logger };
};

describe('serveInvocations', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it('runs a request once and restarts when Lambda refuses both its answer and its failure report', async () => {
    const again = { requestId: 'req-1', attemptId: 'attempt-1' };
    const lambda = await fakeLambda({
      deliveries: [again, again, again, again, again],
      responseStatuses: [400, 400, 400, 400, 400],
      errorStatus: 400,
    });
    close = lambda.close;

    const { outcome, handled, exit, logger } = await serve(lambda);

    expect(handled).toHaveLength(1);
    expect(outcome).toBeInstanceOf(Exited);
    expect(exit).toHaveBeenCalledWith(1);
    expect(logger.error).toHaveBeenCalledWith(
      'lambda refused the answer',
      expect.objectContaining({
        lambda_request_id: 'req-1',
        status: 400,
        detail: expect.stringContaining('InvalidStateTransition'),
      })
    );
    // Every call names the attempt it answers.
    expect(lambda.posts.map((post) => post.attemptId)).toEqual([
      'attempt-1',
      'attempt-1',
    ]);
  });

  it('does not run a request again when Lambda hands back an attempt whose answer it refused', async () => {
    const again = { requestId: 'req-1', attemptId: 'attempt-1' };
    const lambda = await fakeLambda({
      deliveries: [again, again, again],
      responseStatuses: [413, 413, 413],
      errorStatus: 202,
    });
    close = lambda.close;

    const { outcome, handled, exit } = await serve(lambda);

    expect(handled).toHaveLength(1);
    expect(outcome).toBeInstanceOf(Exited);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('serves a new attempt at a request whose earlier answer Lambda refused', async () => {
    const lambda = await fakeLambda({
      deliveries: [
        { requestId: 'req-1', attemptId: 'attempt-1' },
        { requestId: 'req-1', attemptId: 'attempt-2' },
      ],
      responseStatuses: [413, 202],
      errorStatus: 202,
    });
    close = lambda.close;

    const { outcome, handled, exit } = await serve(lambda);

    expect(handled.map((invocation) => invocation.attemptId)).toEqual([
      'attempt-1',
      'attempt-2',
    ]);
    expect(outcome).toBe('still serving');
    expect(exit).not.toHaveBeenCalled();
  });
});
