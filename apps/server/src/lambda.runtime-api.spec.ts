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
  type RuntimeApi,
  type Turn,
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
  /** Absent where the platform sends no attempt id: the header is optional. */
  attemptId?: string;
}

interface Post {
  path: string;
  attemptId: string | undefined;
  body: string;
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
  let nexts = 0;
  let answers = 0;
  const refusal = JSON.stringify({
    errorMessage: 'Invalid state transition',
    errorType: 'InvalidStateTransition',
  });
  const server = createServer(
    (request: IncomingMessage, response: ServerResponse) => {
      const path = request.url ?? '';
      if (path.endsWith('/next')) {
        const delivery = options.deliveries[nexts++];
        if (!delivery) {
          held.push(response);
          return;
        }
        response.writeHead(200, {
          'lambda-runtime-aws-request-id': delivery.requestId,
          ...(delivery.attemptId
            ? { 'lambda-runtime-invocation-id': delivery.attemptId }
            : {}),
          'lambda-runtime-deadline-ms': String(Date.now() + 60_000),
          'content-type': 'application/json',
        });
        response.end(JSON.stringify({ rawPath: '/mcp' }));
        return;
      }
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const header = request.headers['lambda-runtime-invocation-id'];
        posts.push({
          path: path.slice(path.lastIndexOf('/') + 1),
          attemptId: Array.isArray(header) ? header[0] : header,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        const status = path.endsWith('/response')
          ? (options.responseStatuses[answers++] ?? 202)
          : options.errorStatus;
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(status === 202 ? '{"status":"OK"}' : refusal);
      });
    }
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    address: `127.0.0.1:${port}`,
    posts,
    nexts: () => nexts,
    close: () =>
      new Promise<void>((resolve) => {
        for (const response of held) response.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

type FakeLambda = Awaited<ReturnType<typeof fakeLambda>>;

class Exited extends Error {
  constructor(readonly code: number) {
    super(`exited with ${code}`);
  }
}

const answerOk = (api: RuntimeApi, invocation: Invocation) =>
  api.respond(invocation, JSON.stringify({ statusCode: 200 }));

/** Serves invocations from the fake until the runtime exits or a second passes. */
const serve = async (
  lambda: FakeLambda,
  handleWith: (
    api: RuntimeApi,
    invocation: Invocation,
    turn: Turn
  ) => Promise<void> = answerOk
) => {
  const logger = spyLogger();
  const api = runtimeApiAt(lambda.address);
  const handled: Invocation[] = [];
  const handle = async (invocation: Invocation, turn: Turn) => {
    handled.push(invocation);
    await handleWith(api, invocation, turn);
  };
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

const failureReported = (post: Post | undefined) =>
  post?.path === 'error'
    ? (JSON.parse(post.body) as { errorType: string })
    : null;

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
    expect(lambda.nexts()).toBe(1);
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
    // The answer, then the failure report; each names the attempt it answers.
    expect(lambda.posts.map((post) => [post.path, post.attemptId])).toEqual([
      ['response', 'attempt-1'],
      ['error', 'attempt-1'],
    ]);
    expect(failureReported(lambda.posts[1])).toMatchObject({
      errorType: 'Runtime.AnswerRefused',
    });
  });

  it.each([
    {
      ended: 'Lambda refused its answer',
      responseStatuses: [413],
      handleWith: answerOk,
      errorType: 'Runtime.AnswerRefused',
    },
    {
      ended: 'the handler threw after its writes',
      responseStatuses: [],
      handleWith: () => Promise.reject(new Error('lost the connection')),
      errorType: 'Runtime.HandlerError',
    },
  ])(
    'does not run an attempt again when Lambda hands it back after $ended',
    async ({ responseStatuses, handleWith, errorType }) => {
      const again = { requestId: 'req-1', attemptId: 'attempt-1' };
      const lambda = await fakeLambda({
        deliveries: [again, again, again],
        responseStatuses,
        errorStatus: 202,
      });
      close = lambda.close;

      const { outcome, handled, exit } = await serve(lambda, handleWith);

      expect(handled).toHaveLength(1);
      // The failure report was taken, and the attempt came back on the next ask.
      expect(failureReported(lambda.posts.at(-1))).toMatchObject({ errorType });
      expect(lambda.nexts()).toBe(2);
      expect(outcome).toBeInstanceOf(Exited);
      expect(exit).toHaveBeenCalledWith(1);
    }
  );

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
    expect(lambda.nexts()).toBe(3);
    expect(outcome).toBe('still serving');
    expect(exit).not.toHaveBeenCalled();
  });

  it('serves distinct requests where Lambda sends no attempt id, and stops one handed back', async () => {
    const lambda = await fakeLambda({
      deliveries: [
        { requestId: 'req-1' },
        { requestId: 'req-2' },
        { requestId: 'req-2' },
      ],
      responseStatuses: [202, 202, 202],
      errorStatus: 202,
    });
    close = lambda.close;

    const { outcome, handled, exit } = await serve(lambda);

    expect(handled.map((invocation) => invocation.requestId)).toEqual([
      'req-1',
      'req-2',
    ]);
    expect(lambda.posts.map((post) => [post.path, post.attemptId])).toEqual([
      ['response', undefined],
      ['response', undefined],
    ]);
    expect(lambda.nexts()).toBe(3);
    expect(outcome).toBeInstanceOf(Exited);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it.each([
    { answer: 'takes', statuses: [202], posted: ['response'] },
    { answer: 'refuses', statuses: [400], posted: ['response', 'error'] },
  ])(
    'restarts before taking another invocation when the handler asks, and Lambda $answer its answer',
    async ({ statuses, posted }) => {
      const lambda = await fakeLambda({
        deliveries: [
          { requestId: 'req-1', attemptId: 'attempt-1' },
          { requestId: 'req-2', attemptId: 'attempt-2' },
        ],
        responseStatuses: statuses,
        errorStatus: 202,
      });
      close = lambda.close;

      const { outcome, handled, exit } = await serve(
        lambda,
        async (api, invocation, turn) => {
          turn.restartAfter();
          await answerOk(api, invocation);
        }
      );

      expect(handled).toHaveLength(1);
      expect(lambda.posts.map((post) => post.path)).toEqual(posted);
      expect(lambda.nexts()).toBe(1);
      expect(outcome).toBeInstanceOf(Exited);
      expect(exit).toHaveBeenCalledWith(1);
    }
  );
});
