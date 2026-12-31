import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";

/** To give to the engine: how long a message has, if not for `withLimit`. */
export const LIMIT_MS = 3_600_001;

/** How long `run` has: far more than a slow computer takes. */
const CAP_MS = 30_000;
/** Then, how long what it had begun has to end. */
const END_MS = 5_000;

export interface Limits {
  /** The messages that have begun to leave. */
  begun: number;
  /** Those that have not ended yet. */
  pending: number;
  /** The most that were leaving at the same time. */
  together: number;
}

/**
 * While `run` lasts, a message is out of time when `isOver` says so. A real
 * limit, short enough for a test, can pass on a slow computer before the
 * answers that are already there have been read. Fails when `run` does not end.
 */
export async function withLimit<T>(
  isOver: (limits: Limits) => boolean,
  run: () => Promise<T>,
): Promise<T> {
  const { setTimeout: sleep } = timers;
  const limits = { begun: 0, pending: 0, together: 0 };
  const ended = new AbortController();
  const { signal } = ended;
  let isCapped = false;
  const replace = (by: typeof sleep) => {
    timers.setTimeout = by;
    syncBuiltinESMExports();
  };
  replace(async (ms, value, options) => {
    if (!ms || ms < LIMIT_MS) return sleep(ms, value, options);
    limits.begun++;
    limits.pending++;
    limits.together = Math.max(limits.together, limits.pending);
    // A longer wait is not the one asked for: it lasts until the cap.
    const isPast = () => ms === LIMIT_MS && isOver(limits);
    try {
      do await sleep(5, null, options);
      while (!isCapped && !signal.aborted && !isPast());
    } finally {
      limits.pending--;
    }
    return value as never;
  });
  try {
    const running = run();
    const cap = sleep(CAP_MS, null, { signal }).then(() => {
      isCapped = true;
      return `${limits.begun} messages had begun to leave, ${limits.pending} had not ended`;
    });
    const stuck = await Promise.race([running.then(() => null), cap]);
    if (stuck === null) return await running;
    // Every message is out of time now: nothing is left for the next tests.
    const end = sleep(END_MS, null, { signal });
    await Promise.race([running.catch(() => {}), end]);
    throw new Error(`Not over after ${CAP_MS / 1000} s: ${stuck}`);
  } finally {
    ended.abort();
    replace(sleep);
  }
}
