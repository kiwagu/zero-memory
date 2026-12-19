import { drainDetached, runDetached, type Logger } from '@workspace/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { answerInvocation } from './lambda.answer.js';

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

/** A side write that lands only when the test says so. */
const heldWrite = (
  logger: Logger,
  options?: { beforeAnswer: boolean }
): { landed: () => boolean; release: () => void } => {
  let landed = false;
  let release: () => void = () => undefined;
  runDetached(
    () =>
      new Promise<void>((resolve) => {
        release = () => {
          landed = true;
          resolve();
        };
      }),
    logger,
    'failed to write',
    {},
    options
  );
  return { landed: () => landed, release: () => release() };
};

describe('answerInvocation', () => {
  // Writes are tracked process-wide; never let one test's leftovers reach the next.
  afterEach(async () => {
    expect(await drainDetached(1_000)).toBe(0);
  });

  it('answers while a side write is still in flight, and lands it before handing the instance back', async () => {
    const logger = spyLogger();
    const usage = heldWrite(logger);
    setTimeout(usage.release, 50);
    const landedWhenAnswered: boolean[] = [];

    await answerInvocation(
      async () => {
        landedWhenAnswered.push(usage.landed());
      },
      Date.now() + 5_000,
      logger
    );

    expect(landedWhenAnswered).toEqual([false]);
    expect(usage.landed()).toBe(true);
  });

  it('holds the answer for a write a later request reads, which may run on another instance', async () => {
    const logger = spyLogger();
    const session = heldWrite(logger, { beforeAnswer: true });
    setTimeout(session.release, 50);
    const savedWhenAnswered: boolean[] = [];

    await answerInvocation(
      async () => {
        savedWhenAnswered.push(session.landed());
      },
      Date.now() + 5_000,
      logger
    );

    expect(savedWhenAnswered).toEqual([true]);
  });

  it('stops waiting before the deadline and says how many side writes are left', async () => {
    const logger = spyLogger();
    const stuck = heldWrite(logger);
    const answer = vi.fn(async () => undefined);
    const deadline = Date.now() + 700;

    await answerInvocation(answer, deadline, logger);
    const returnedAt = Date.now();
    stuck.release();

    expect(answer).toHaveBeenCalledTimes(1);
    expect(returnedAt).toBeLessThan(deadline);
    expect(logger.warn).toHaveBeenCalledWith(
      'side writes still pending when the instance froze',
      { pending: 1 }
    );
  });
});
