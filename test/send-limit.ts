import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";

/** To give to the engine: how long a message has, if not for `withLimit`. */
export const LIMIT_MS = 3_600_001;

export interface Limits {
  /** The messages that have begun to leave. */
  begun: number;
  /** Those that have not ended yet. */
  pending: number;
}

/**
 * While `run` lasts, a message is out of time when `isOver` says so. A real
 * limit, short enough for a test, can pass on a slow computer before the
 * answers that are already there have been read.
 */
export async function withLimit<T>(
  isOver: (limits: Limits) => boolean,
  run: () => Promise<T>,
): Promise<T> {
  const { setTimeout: sleep } = timers;
  const limits = { begun: 0, pending: 0 };
  const replace = (by: typeof sleep) => {
    timers.setTimeout = by;
    syncBuiltinESMExports();
  };
  replace(async (ms, value, options) => {
    if (ms !== LIMIT_MS) return sleep(ms, value, options);
    limits.begun++;
    limits.pending++;
    try {
      do await sleep(5, null, options);
      while (!isOver(limits));
    } finally {
      limits.pending--;
    }
    return value as never;
  });
  try {
    return await run();
  } finally {
    replace(sleep);
  }
}
