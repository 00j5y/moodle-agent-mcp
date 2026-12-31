import { setTimeout as sleep } from "node:timers/promises";
import { Connections } from "./connections.ts";
import { readPaths } from "./settings.ts";

/** Never asks the site, or the vault, more often than this. */
const MIN_STEP_MS = 1_000;

/**
 * Waits for the next pass, and keeps the session alive meanwhile. One object
 * for the whole life of a program, so that the keychain is asked only once.
 */
export class Keeper {
  readonly #connections = new Connections({
    link: null,
    ...readPaths(process.env),
  });

  async wait(ms: number, signal: AbortSignal): Promise<void> {
    let left = ms;
    while (left > 0 && !signal.aborted) {
      // What is wrong is told by the pass, which reads the same vault.
      const next = await this.#connections.keepSession().catch(() => null);
      // A visit due as the wait ends is left to the pass which follows.
      const step =
        next === null || next >= left - MIN_STEP_MS
          ? left
          : Math.max(next, MIN_STEP_MS);
      await sleep(step, null, { signal }).catch(() => {});
      left -= step;
    }
  }
}
