import { setTimeout as sleep } from "node:timers/promises";
import { type Held, nextTry, type Search } from "./deliveries.ts";
import type { Destination } from "./destinations.ts";
import { insist } from "./private-file.ts";
import { Problem } from "./problem.ts";
import type { Message } from "./reminder-message.ts";
import { delayOf, type ReminderSettings } from "./reminder-settings.ts";
import { type Notice, noticesDue, quietUntil } from "./reminders.ts";
import type { Calendar } from "./status.ts";
import { instantOf } from "./timezone.ts";

const SEND_TIMEOUT_MS = 30_000;
/** Further deadlines go in another message, right after. */
export const MAX_NOTICES = 20;
/** Refused or not. Something is wrong when one pass needs more. */
const MAX_MESSAGES = 10;

export interface Report {
  name: string;
  /** How many messages left. */
  sent: number;
  /** Why the last one did not. */
  problem: Problem | null;
  /** What is due there and has not left, now or earlier. */
  held: Held | null;
  /** What the service does not want, now or earlier. */
  refused: Refusal[];
}

/** A reminder that is due and set aside: the others do not wait for it. */
export interface Refusal {
  notice: Notice;
  problem: Problem;
  /** Refused just now. */
  isNew: boolean;
  /** No other reminder of this deadline is to come, to try again. */
  isLast: boolean;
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
    const report: Report = {
      name,
      sent: 0,
      problem: null,
      held: null,
      refused: [],
    };
    const pause = () => sleep(pauseMs, null, { signal }).catch(() => {});
    const compose = (notices: Notice[]) =>
      present.message(calendar.state, notices);
    /** By identifier of event: refused together, because of one at least. */
    let suspects = new Set<string>();
    const refusedNow = new Set<string>();
    let left = 0;

    function choose(due: Notice[]): Notice[] {
      const group = due.filter(({ event }) => suspects.has(event.uid));
      if (group.length === 0) suspects = new Set();
      // Until something is accepted, the service may refuse everything.
      const isInDoubt = refusedNow.size > 0 && report.sent === 0;
      const chosen =
        group.length > 0
          ? group.slice(0, Math.ceil(group.length / 2))
          : due.slice(0, isInDoubt ? 1 : MAX_NOTICES);
      while (chosen.length > 1 && !fits(compose(chosen))) chosen.pop();
      left = due.length - chosen.length;
      return chosen;
    }

    // A few more tries to end a search: what was refused has to be told.
    for (
      let tries = 0;
      (tries < MAX_MESSAGES || suspects.size > 0) && !signal?.aborted;
      tries++
    ) {
      const booking = deliveries.book(
        name,
        id,
        clock,
        settings.changes,
        (...known) => {
          const refusalOf = deliveries.refusals(name, id);
          return choose(search(...known).filter((due) => !refusalOf?.(due)));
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
        if (problem.code === "messageRefused") {
          await insist(
            () => deliveries.refused(name, id, booking, problem),
            signal,
          );
          const uids = booking.notices.map(({ event }) => event.uid);
          suspects = new Set(uids.length > 1 ? uids : []);
          if (uids.length === 1) refusedNow.add(uids[0] ?? "");
          if (left > 0 || suspects.size > 0) await pause();
          continue;
        }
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
      if (left > 0) await pause();
    }
    const refused = await insist(
      () => setAside(calendar, settings, name, clock()),
      signal,
    );
    report.refused = refused.map((refusal) => ({
      ...refusal,
      isNew: refusedNow.has(refusal.notice.event.uid),
    }));
    return report;
  }

  // All of them end before the file is closed, even when one cannot use it.
  const results = await Promise.allSettled(destinations.map(tell));
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

/** What is due there, and that the service refused. */
export function setAside(
  calendar: Calendar,
  settings: ReminderSettings,
  name: string,
  now: number,
): Refusal[] {
  const { id, store, zone } = calendar;
  const { deliveries } = store;
  const refusalOf = deliveries.refusals(name, id);
  const delays = settings.before.map(delayOf);
  const isLast = ({ kind, event }: Notice) =>
    kind === "missing" ||
    delays.every((delay) => instantOf(event.start, zone) - delay <= now);
  const state = deliveries.state(name);
  if (!refusalOf || !state) return [];
  const search = searchIn(calendar, settings, null);
  return search(now, state.sinceChange, deliveries.told(name, id)).flatMap(
    (notice) => {
      const problem = refusalOf(notice);
      return problem
        ? [{ notice, problem, isNew: false, isLast: isLast(notice) }]
        : [];
    },
  );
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
    throw new Problem("sendTimeout", destination.name);
  };
  try {
    await Promise.race([destination.send(message, tooLate.signal), timeout()]);
  } catch (error) {
    throw error instanceof Problem ? error : new Problem("sendFailed");
  } finally {
    sent.abort();
  }
}
