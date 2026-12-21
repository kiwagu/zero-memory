import type { Logger } from '@workspace/logger';

/** One invocation as the Lambda Runtime API hands it over. */
export interface Invocation {
  readonly requestId: string;
  /** Lambda's id for this attempt at the request; null where it sends none. */
  readonly attemptId: string | null;
  /** When the invocation times out, in epoch milliseconds. */
  readonly deadline: number;
  readonly event: unknown;
}

export interface InvocationError {
  readonly errorType: string;
  readonly errorMessage: string;
}

/** Lambda answered a runtime call with something other than success. */
export class RuntimeApiRefusal extends Error {
  constructor(
    readonly call: 'next' | 'response' | 'error',
    readonly status: number,
    readonly detail: string
  ) {
    super(`The Runtime API refused ${call} with ${status}: ${detail}`);
    this.name = 'RuntimeApiRefusal';
  }
}

/** The calls a runtime makes to Lambda for each invocation. */
export interface RuntimeApi {
  next(): Promise<Invocation>;
  respond(invocation: Invocation, body: string): Promise<void>;
  fail(invocation: Invocation, error: InvocationError): Promise<void>;
}

const ATTEMPT_HEADER = 'lambda-runtime-invocation-id';

/** Lambda's own reason for a refusal is in the body; keep enough to read it. */
const refusalOf = async (
  call: RuntimeApiRefusal['call'],
  response: Response
): Promise<RuntimeApiRefusal> =>
  new RuntimeApiRefusal(
    call,
    response.status,
    (await response.text().catch(() => '')).slice(0, 500)
  );

/**
 * The Runtime API at the address Lambda gives the runtime. Every call checks
 * Lambda's status: an answer or a failure report Lambda did not take throws,
 * instead of passing for delivered. Each post names the attempt it answers,
 * so Lambda can tell a late answer from a current one.
 */
export const runtimeApiAt = (address: string): RuntimeApi => {
  const base = `http://${address}/2018-06-01/runtime/invocation`;
  const attemptHeaders = (invocation: Invocation): Record<string, string> =>
    invocation.attemptId ? { [ATTEMPT_HEADER]: invocation.attemptId } : {};
  return {
    next: async () => {
      const next = await fetch(`${base}/next`);
      if (!next.ok) {
        throw await refusalOf('next', next);
      }
      return {
        requestId: next.headers.get('lambda-runtime-aws-request-id') ?? '',
        attemptId: next.headers.get(ATTEMPT_HEADER),
        deadline: Number(next.headers.get('lambda-runtime-deadline-ms')),
        event: await next.json(),
      };
    },
    respond: async (invocation, body) => {
      const posted = await fetch(`${base}/${invocation.requestId}/response`, {
        method: 'POST',
        headers: attemptHeaders(invocation),
        body,
      });
      if (!posted.ok) {
        throw await refusalOf('response', posted);
      }
    },
    fail: async (invocation, error) => {
      const posted = await fetch(`${base}/${invocation.requestId}/error`, {
        method: 'POST',
        headers: {
          ...attemptHeaders(invocation),
          'lambda-runtime-function-error-type': error.errorType,
        },
        body: JSON.stringify(error),
      });
      if (!posted.ok) {
        throw await refusalOf('error', posted);
      }
    },
  };
};

const sameAttempt = (a: Invocation, b: Invocation): boolean =>
  a.requestId === b.requestId && a.attemptId === b.attemptId;

/** What a handler may ask of the loop for the invocation it serves. */
export interface Turn {
  /**
   * End the instance once this invocation is settled, before taking another:
   * the handler leaves work running that must not resume inside a later one.
   */
  restartAfter(): void;
}

/**
 * Serves invocations one after another for as long as the instance lives.
 * `handle` answers an invocation through the Runtime API itself; when it
 * throws, the invocation is reported as failed.
 *
 * An attempt is served at most once. Lambda uses each attempt id once, yet it
 * kept handing back an invocation whose answer it had not taken; serving it
 * again ran the same request again (a write as often as Lambda repeated it)
 * until the invocation timed out. So when the attempt just served comes back,
 * however it ended, or when Lambda refuses both the answer and the failure
 * report, the runtime exits: that ends the invocation at once and starts a
 * fresh instance. A new attempt at the same request (Lambda retrying an
 * asynchronous invocation) is served as usual. A refused answer is logged
 * with Lambda's own reason.
 */
export const serveInvocations = async (
  api: RuntimeApi,
  handle: (invocation: Invocation, turn: Turn) => Promise<void>,
  logger: Logger,
  exit: (code: number) => never
): Promise<never> => {
  let served: Invocation | null = null;
  for (;;) {
    let invocation: Invocation;
    try {
      invocation = await api.next();
    } catch (error) {
      logger.error(
        'the runtime API handed over no invocation; restarting the runtime',
        { error: error instanceof Error ? error.message : String(error) }
      );
      return exit(1);
    }
    const ids = {
      lambda_request_id: invocation.requestId,
      lambda_attempt_id: invocation.attemptId,
    };
    if (served && sameAttempt(served, invocation)) {
      logger.error(
        'lambda handed back an invocation already served; restarting the runtime',
        ids
      );
      return exit(1);
    }
    served = invocation;
    let restart = false;
    try {
      await handle(invocation, {
        restartAfter: () => {
          restart = true;
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      let errorType = 'Runtime.HandlerError';
      if (error instanceof RuntimeApiRefusal && error.call === 'response') {
        errorType = 'Runtime.AnswerRefused';
        logger.error('lambda refused the answer', {
          ...ids,
          status: error.status,
          detail: error.detail,
        });
      } else {
        logger.error('invocation failed', { error: message });
      }
      try {
        await api.fail(invocation, { errorType, errorMessage: message });
      } catch (failure) {
        logger.error(
          'lambda refused the failure report too; restarting the runtime',
          {
            ...ids,
            error: failure instanceof Error ? failure.message : String(failure),
          }
        );
        return exit(1);
      }
    }
    if (restart) {
      logger.warn(
        'restarting the runtime: the invocation left work running',
        ids
      );
      return exit(1);
    }
  }
};
