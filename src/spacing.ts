/** Between two requests of the same kind: after a success, after a failure. */
export const READ_EVERY_MS = 15 * 60_000;
export const RETRY_AFTER_MS = 60_000;
/** Computers adjust their clock by a little all the time: not a set back. */
const CLOCK_ADJUSTMENT_MS = 60_000;

export function isDue(
  lastAttempt: number,
  hasFailed: boolean,
  now: number,
): boolean {
  return (
    wasSetBack(lastAttempt, now) ||
    now - lastAttempt >= (hasFailed ? RETRY_AFTER_MS : READ_EVERY_MS)
  );
}

/** The clock was set back since then: that instant says nothing any more. */
export function wasSetBack(since: number, now: number): boolean {
  return now - since < -CLOCK_ADJUSTMENT_MS;
}
