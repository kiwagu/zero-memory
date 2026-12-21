import {
  drainBeforeAnswer,
  drainDetached,
  type Logger,
} from '@workspace/logger';

import type { FunctionUrlResult } from './lambda.function-url.js';

/**
 * Keep this much of the invocation's time for asking the Runtime API for the
 * next one. Lambda freezes an instance when it asks; an invocation still
 * running at its deadline is timed out instead, and the runtime restarts,
 * dropping whatever was still pending.
 */
const NEXT_RESERVE_MS = 500;

/** What is left of the invocation once the reserve is set aside. */
export const remainingBudget = (deadline: number): number =>
  Math.max(0, deadline - Date.now() - NEXT_RESERVE_MS);

/**
 * Keep this much of the invocation for answering a request whose work has not
 * finished. The edge cuts the connection at the function's timeout, and a
 * request still running then leaves no line at all; answering first leaves
 * one that names it.
 */
const LATE_RESERVE_MS = 5_000;

const GATEWAY_TIMEOUT: FunctionUrlResult = {
  statusCode: 504,
  headers: { 'content-type': 'text/plain' },
  body: 'Gateway Timeout',
  isBase64Encoded: false,
};

/**
 * A request's result, or a 504 when its work is still running once only the
 * reserve is left before the deadline. A late request is named in the log
 * (`describe` says how), and `late` tells the caller its work is still
 * running.
 */
export const resultInTime = async (
  work: Promise<FunctionUrlResult>,
  deadline: number,
  describe: () => Record<string, unknown>,
  logger: Logger
): Promise<{ result: FunctionUrlResult; late: boolean }> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(
      () => resolve('late'),
      Math.max(0, deadline - Date.now() - LATE_RESERVE_MS)
    );
  });
  try {
    const outcome = await Promise.race([work, late]);
    if (outcome !== 'late') {
      return { result: outcome, late: false };
    }
    // Whatever the work does from here on, nobody waits for it.
    work.catch(() => undefined);
    logger.error(
      'request still running close to the deadline; answered 504',
      describe()
    );
    return { result: GATEWAY_TIMEOUT, late: true };
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Hands a request's answer to Lambda as soon as it may go, then lands the
 * side writes the request started before the instance is handed back.
 *
 * A function URL delivers the answer the moment the runtime posts it, but
 * Lambda freezes the instance only when the runtime asks for the next
 * invocation; the time in between is still this invocation's. So the client
 * waits only for the writes a later request reads (the session record, which
 * the next request may load on another instance), never for metering or
 * auditing stuck behind a slow database. Even those it waits for only until
 * the deadline: past it, the answer goes out without them, and says so.
 *
 * The side writes are drained whether or not the answer could be posted, so a
 * failed post does not freeze the instance on a hand-off still in flight while
 * the invocation has time left.
 */
export const answerInvocation = async (
  answer: () => Promise<unknown>,
  deadline: number,
  logger: Logger
): Promise<void> => {
  const unsaved = await drainBeforeAnswer(remainingBudget(deadline));
  if (unsaved > 0) {
    logger.warn('writes a later request reads still pending at the answer', {
      pending: unsaved,
    });
  }
  try {
    await answer();
  } finally {
    const pending = await drainDetached(remainingBudget(deadline));
    if (pending > 0) {
      logger.warn('side writes still pending when the instance froze', {
        pending,
      });
    }
  }
};
