/** Between two passes of `watch`. */
export const PASS_MS = 300_000;

/** For NODE_OPTIONS: runs this before a command. */
export function preloaded(code: string): string {
  return `--import=data:text/javascript,${encodeURIComponent(code)}`;
}

/**
 * Loaded before the command: 5 minutes pass at each wait between two passes.
 * After so many waits, the user stops it.
 */
export const fastClock = (waits: number) => `
import timers from "node:timers/promises";
import { syncBuiltinESMExports } from "node:module";
const now = Date.now;
const sleep = timers.setTimeout;
let skipped = 0;
let waits = 0;
Date.now = () => now() + skipped;
timers.setTimeout = (ms, ...rest) => {
  if (ms < ${PASS_MS}) return sleep(ms, ...rest);
  skipped += ms;
  if (++waits === ${waits}) process.emit("SIGINT");
  return sleep(10, ...rest);
};
syncBuiltinESMExports();`;
