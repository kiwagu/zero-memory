import { drainDetached, runDetached, type Logger } from '@workspace/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { answerInvocation, resultInTime } from './lambda.answer.js';
import type { FunctionUrlResult } from './lambda.function-url.js';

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

  it('lands the side writes even when posting the answer fails', async () => {
    const logger = spyLogger();
    const handOff = heldWrite(logger);
    setTimeout(handOff.release, 50);

    await expect(
      answerInvocation(
        () => Promise.reject(new Error('runtime API unreachable')),
        Date.now() + 5_000,
        logger
      )
    ).rejects.toThrow('runtime API unreachable');

    expect(handOff.landed()).toBe(true);
  });

  it('answers at the deadline when a write a later request reads never lands, and says so', async () => {
    const logger = spyLogger();
    const session = heldWrite(logger, { beforeAnswer: true });
    const startedAt = Date.now();
    const deadline = startedAt + 700;
    let answeredAt = 0;

    await answerInvocation(
      async () => {
        answeredAt = Date.now();
      },
      deadline,
      logger
    );
    const returnedAt = Date.now();
    session.release();

    // It waited for the write (the budget is 200 ms: the deadline less the
    // reserve kept for asking for the next invocation), then answered anyway.
    expect(answeredAt - startedAt).toBeGreaterThanOrEqual(150);
    expect(returnedAt).toBeLessThan(deadline);
    expect(logger.warn).toHaveBeenCalledWith(
      'writes a later request reads still pending at the answer',
      { pending: 1 }
    );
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

describe('resultInTime', () => {
  const ok: FunctionUrlResult = {
    statusCode: 200,
    headers: {},
    body: 'done',
    isBase64Encoded: false,
  };
  // The reserve is 5 s: with this deadline the work has 200 ms.
  const deadlineIn = (now: number) => now + 5_200;

  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes on work that finishes within the last moment before the reserve', async () => {
    vi.useFakeTimers();
    const logger = spyLogger();
    const work = new Promise<FunctionUrlResult>((resolve) =>
      setTimeout(() => resolve(ok), 199)
    );
    const answered = resultInTime(
      work,
      deadlineIn(Date.now()),
      () => ({ path: '/mcp' }),
      logger
    );

    await vi.advanceTimersByTimeAsync(199);

    await expect(answered).resolves.toEqual({ result: ok, late: false });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('answers 504 exactly when only the reserve is left, and names the request', async () => {
    vi.useFakeTimers();
    const logger = spyLogger();
    let settled = false;
    const answered = resultInTime(
      new Promise<FunctionUrlResult>(() => undefined),
      deadlineIn(Date.now()),
      () => ({ method: 'POST', path: '/mcp', tool: 'recall' }),
      logger
    ).finally(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(199);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const { result, late } = await answered;
    expect(late).toBe(true);
    expect(result.statusCode).toBe(504);
    expect(logger.error).toHaveBeenCalledWith(
      'request still running close to the deadline; answered 504',
      { method: 'POST', path: '/mcp', tool: 'recall' }
    );
  });
});
