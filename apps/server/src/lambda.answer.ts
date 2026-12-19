import {
  drainBeforeAnswer,
  drainDetached,
  type Logger,
} from '@workspace/logger';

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
