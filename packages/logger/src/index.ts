import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogContext = Record<string, unknown>;

export interface Logger {
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, context?: LogContext): void;
  child(bindings: LogContext): Logger;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const resolveMinLevel = (): LogLevel => {
  const raw = (process.env.LOG_LEVEL ?? '').toLowerCase();
  if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error') {
    return raw;
  }
  return 'info';
};

/** Default rotation cap for the file sink (lines kept). */
const DEFAULT_LOG_MAX_LINES = 200;

const resolveMaxLines = (): number => {
  const raw = Number(process.env.ZM_LOG_MAX_LINES);
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_LOG_MAX_LINES;
};

let logDirEnsured = false;

/**
 * Best-effort mirror of a log line to the file at ZM_LOG_FILE, trimmed to the
 * last ZM_LOG_MAX_LINES (default 200) so it never grows unbounded — a
 * persistent, rotating copy of exactly the lines the console shows, for
 * after-the-fact diagnostics (e.g. the plugin's short-lived brief/ingest hooks,
 * whose stderr otherwise only surfaces under `claude --debug`). Opt-in via the
 * env var so only apps that want it (the watcher) pay for it; never throws — a
 * logging failure must not break the caller.
 */
const appendToLogFile = (line: string): void => {
  const path = process.env.ZM_LOG_FILE;
  if (!path) {
    return;
  }
  try {
    if (!logDirEnsured) {
      mkdirSync(dirname(path), { recursive: true });
      logDirEnsured = true;
    }
    appendFileSync(path, `${line}\n`);
    const cap = resolveMaxLines();
    // A trailing '' follows the final newline, so real line count is length - 1.
    const lines = readFileSync(path, 'utf8').split('\n');
    if (lines.length - 1 > cap) {
      writeFileSync(path, lines.slice(lines.length - 1 - cap).join('\n'));
    }
  } catch {
    // ignore — logging must never break the app
  }
};

/** Source of ambient log fields, e.g. a correlation id from an ALS store. */
export type LogContextResolver = () => LogContext | undefined;

let contextResolver: LogContextResolver | undefined;

/**
 * Register a source of ambient fields merged into every log entry (typically a
 * request/run correlation id from an AsyncLocalStorage the app layer owns).
 * Keeps this package a dependency-free leaf: the store lives upstream, the
 * logger only reads it through this hook. Explicit call-site bindings win over
 * resolved fields. Pass undefined to clear (tests).
 */
export const setLogContextResolver = (
  resolver: LogContextResolver | undefined
): void => {
  contextResolver = resolver;
};

const write = (
  level: LogLevel,
  name: string,
  bindings: LogContext,
  message: string,
  context?: LogContext
): void => {
  if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[resolveMinLevel()]) {
    return;
  }
  // Ambient fields (e.g. the request/run correlation id) come first so an
  // explicit call-site binding or context still wins on key collision.
  const ambient = contextResolver?.();
  const entry = {
    level,
    time: new Date().toISOString(),
    name,
    msg: message,
    ...ambient,
    ...bindings,
    ...context,
  };
  const line = JSON.stringify(entry);
  // Persistent rotating copy first (same lines, same level gate as the
  // console) so it captures output regardless of stdout/stderr routing.
  appendToLogFile(line);
  // LOG_STDERR=1 sends every level to stderr — required by stdio transports
  // (e.g. MCP) where stdout must carry protocol frames only.
  if (level === 'error' || process.env.LOG_STDERR === '1') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
};

const buildLogger = (name: string, bindings: LogContext): Logger => ({
  debug: (message, context) => write('debug', name, bindings, message, context),
  info: (message, context) => write('info', name, bindings, message, context),
  warn: (message, context) => write('warn', name, bindings, message, context),
  error: (message, context) => write('error', name, bindings, message, context),
  child: (childBindings) =>
    buildLogger(name, { ...bindings, ...childBindings }),
});

export const createLogger = (name: string, bindings: LogContext = {}): Logger =>
  buildLogger(name, bindings);

export interface DetachedOptions {
  /**
   * A later request reads what this writes, and on a serverless runtime that
   * request may run on another instance. The answer then must not go out
   * before the write lands: a runtime that answers before it drains waits for
   * these first ({@link drainBeforeAnswer}).
   */
  beforeAnswer?: boolean;
}

/**
 * Starts `task` without awaiting it, for side writes (metering, auditing) that
 * must never break — or even slow — the operation they record. A failure is
 * logged at warn with `context` and the error message, then dropped. The task
 * starts one microtask later, so a synchronous throw from a misbehaving
 * adapter becomes a rejection the single catch handles and never reaches the
 * caller.
 */
export const runDetached = (
  task: () => unknown,
  logger: Logger,
  message: string,
  context: LogContext = {},
  options: DetachedOptions = {}
): void => {
  const pending: Promise<void> = Promise.resolve()
    .then(task)
    .then(
      () => undefined,
      (error: unknown) => {
        logger.warn(message, {
          ...context,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    )
    .finally(() => {
      detached.delete(pending);
      beforeAnswer.delete(pending);
    });
  detached.add(pending);
  if (options.beforeAnswer) {
    beforeAnswer.add(pending);
  }
};

/** Side writes started by {@link runDetached} that have not settled yet. */
const detached = new Set<Promise<void>>();

/** The ones among them that a later request reads. */
const beforeAnswer = new Set<Promise<void>>();

const drain = async (
  writes: Set<Promise<void>>,
  timeoutMs: number
): Promise<number> => {
  const deadline = Date.now() + timeoutMs;
  while (writes.size > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return writes.size;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...writes]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remaining);
      }),
    ]);
    clearTimeout(timer);
  }
  return 0;
};

/**
 * Waits for every side write {@link runDetached} has started, up to
 * `timeoutMs`, and returns how many were still pending when it gave up.
 *
 * A long-lived process never needs this. A runtime that freezes the process
 * once it has finished an invocation (a serverless function) does: a write
 * still in flight at that moment resumes only on the next invocation, or
 * never, when the instance is recycled first. Such a runtime drains before it
 * hands the instance back. Writes started while draining are awaited too.
 */
export const drainDetached = (timeoutMs: number): Promise<number> =>
  drain(detached, timeoutMs);

/**
 * Waits, up to `timeoutMs`, only for the side writes started with
 * `beforeAnswer` — the ones a later request reads — and returns how many were
 * still pending when it gave up. A runtime that answers before it drains calls
 * this before the answer goes out, and {@link drainDetached} after.
 */
export const drainBeforeAnswer = (timeoutMs: number): Promise<number> =>
  drain(beforeAnswer, timeoutMs);

/** Work that outlives a request, described as data. */
export interface BackgroundTask {
  /** Which work, by a name the receiving worker maps to the same code. */
  kind: string;
  /** Its arguments, as JSON. */
  args: Readonly<Record<string, unknown>>;
}

export type BackgroundDispatcher = (task: BackgroundTask) => Promise<void>;

let backgroundDispatcher: BackgroundDispatcher | undefined;

/**
 * Hands every later {@link runInBackground} to `dispatcher` instead of running
 * it in this process — for a runtime that freezes after each response (a
 * serverless function), whose entry installs one at start. `undefined` goes
 * back to running the work here.
 */
export const dispatchBackgroundTo = (
  dispatcher: BackgroundDispatcher | undefined
): void => {
  backgroundDispatcher = dispatcher;
};

/**
 * Starts work that outlives the request that asked for it: a model-backed
 * check of a new memory, a full hygiene scan. In a long-lived process `work`
 * runs here, detached. Where a runtime installed a dispatcher, `task` — the
 * same work as data — is handed to it instead, and `work` never runs here.
 * Either way it counts as a side write {@link drainDetached} waits for, so a
 * function that freezes after answering has made the hand-off first, and a
 * worker running the work itself finishes it.
 *
 * Never rejects: a failure of the work or of the hand-off is logged at error
 * with `context`. Resolves once either has ended, for callers that guard
 * against starting the same work twice.
 */
export const runInBackground = (
  task: BackgroundTask,
  work: () => Promise<unknown>,
  logger: Logger,
  message: string,
  context: LogContext = {}
): Promise<void> => {
  const dispatcher = backgroundDispatcher;
  const pending: Promise<void> = Promise.resolve()
    .then(() => (dispatcher ? dispatcher(task) : work()))
    .then(
      () => undefined,
      (error: unknown) => {
        logger.error(message, {
          ...context,
          task: task.kind,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    )
    .finally(() => {
      detached.delete(pending);
    });
  detached.add(pending);
  return pending;
};
