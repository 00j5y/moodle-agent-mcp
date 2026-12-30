import { setTimeout as sleep } from "node:timers/promises";
import { type Held, nextTry, type Search } from "./deliveries.ts";
import type { Destination } from "./destinations.ts";
import { insist } from "./private-file.ts";
import { Problem } from "./problem.ts";
import type { Message } from "./reminder-message.ts";
import { delayOf, type ReminderSettings } from "./reminder-settings.ts";
import { type Notice, noticesDue, quietUntil } from "./reminders.ts";
import type { Calendar } from "./status.ts";

const SEND_TIMEOUT_MS = 30_000;
/** Further deadlines go in another message, right after. */
export const MAX_NOTICES = 20;
/** Something is wrong when one pass needs more. */
const MAX_MESSAGES = 10;

export interface Report {
  name: string;
  /** How many messages left. */
  sent: number;
  /** Why the last one did not. */
  problem: Problem | null;
  /** What is due there and has not left, now or earlier. */
  held: Held | null;
}

export interface Options {
  clock?: () => number;
  sendTimeoutMs?: number;
  /** Ends once the messages that are leaving are recorded. */
  signal?: AbortSignal | undefined;
}

/**
 * Sends each destination what it has not been told yet. One that fails or
 * hangs does not hold the others back. Nothing leaves while another process
 * holds the file for long: that is for the next pass.
 */
export async function remind(
  calendar: Calendar,
  settings: ReminderSettings,
  destinations: Destination[],
  { clock = Date.now, sendTimeoutMs = SEND_TIMEOUT_MS, signal }: Options = {},
): Promise<Report[]> {
  const { store, id, present } = calendar;
  const { deliveries } = store;
  const search = searchIn(calendar, settings, settings.quiet);

  async function tell(destination: Destination): Promise<Report> {
    const { name, pauseMs = 0, fits = () => true } = destination;
    const report: Report = { name, sent: 0, problem: null, held: null };
    const compose = (notices: Notice[]) =>
      present.message(calendar.state, notices);
    let left = 0;
    while (report.sent < MAX_MESSAGES && !signal?.aborted) {
      const booking = deliveries.book(
        name,
        id,
        clock,
        settings.changes,
        (...known) => {
          const due = search(...known);
          const chosen = due.slice(0, MAX_NOTICES);
          while (chosen.length > 1 && !fits(compose(chosen))) chosen.pop();
          left = due.length - chosen.length;
          return chosen;
        },
      );
      if (!booking) break;
      if ("held" in booking) {
        report.held = booking.held;
        break;
      }
      try {
        await sendInTime(destination, compose(booking.notices), sendTimeoutMs);
      } catch (error) {
        const problem = error as Problem;
        await insist(
          () => deliveries.failed(name, booking.claimedAt, clock(), problem),
          signal,
        );
        report.problem = problem;
        const state = deliveries.state(name);
        report.held = { problem, nextTry: state && nextTry(state) };
        break;
      }
      // Without this record, it would leave again. Nobody else can book
      // anything there as long as the file is held.
      await insist(() => deliveries.sent(name, id, booking, clock()), signal);
      report.sent++;
      if (left > 0) await sleep(pauseMs, null, { signal }).catch(() => {});
    }
    return report;
  }

  // All of them end before the file is closed, even when one cannot use it.
  const results = await Promise.allSettled(destinations.map(tell));
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

/**
 * What this agent has not shown yet. Quiet hours do not count: its user is
 * there. To be recorded once it has been given.
 */
export function pending(
  calendar: Calendar,
  settings: ReminderSettings,
  agent: string,
  clock: () => number = Date.now,
): Notice[] {
  return calendar.store.deliveries.look(
    agent,
    calendar.id,
    clock,
    settings.changes,
    searchIn(calendar, settings, null),
  );
}

function searchIn(
  { store, id, zone, dropsFutureDates }: Calendar,
  settings: ReminderSettings,
  quiet: ReminderSettings["quiet"],
): Search {
  return (now, sinceChange, told) =>
    noticesDue(
      {
        events: store.events(id),
        changes: store.changes(id, 0, sinceChange),
        done: store.deliveries.done(id),
        told,
        sinceChange,
      },
      {
        now,
        zone,
        delays: settings.before.map(delayOf),
        quietUntil: quietUntil(quiet, zone, now),
        dropsFutureDates,
      },
    );
}

/**
 * Goes on without a destination that does not even obey the signal. Always
 * fails with a `Problem`.
 */
export async function sendInTime(
  destination: Destination,
  message: Message,
  timeoutMs = SEND_TIMEOUT_MS,
): Promise<void> {
  const tooLate = new AbortController();
  const sent = new AbortController();
  const timeout = async () => {
    await sleep(timeoutMs, undefined, { signal: sent.signal });
    tooLate.abort();
    throw new Problem("sendTimeout");
  };
  try {
    await Promise.race([destination.send(message, tooLate.signal), timeout()]);
  } catch (error) {
    throw error instanceof Problem ? error : new Problem("sendFailed");
  } finally {
    sent.abort();
  }
}
