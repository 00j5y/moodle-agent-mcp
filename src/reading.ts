import { setTimeout as sleep } from "node:timers/promises";
import { compare } from "./changes.ts";
import type { DateSource } from "./date-source.ts";
import type { Calendar } from "./ical.ts";
import { isBusy } from "./private-file.ts";
import { Problem } from "./problem.ts";
import { type CalendarState, isGoingOn, type Store } from "./store.ts";
import type { TimeZone } from "./timezone.ts";

const POLL_MS = 200;
/** Less than an agent waits for an answer. */
const PATIENCE_MS = 20_000;

/**
 * Reads the calendar again if the last reading is old enough. A failed reading
 * keeps what was known: the state then says what went wrong. `isCurrent` tells
 * whether the user still wants this calendar here: they may have signed out
 * since the link was taken.
 */
export async function updateCalendar(
  store: Store,
  link: DateSource,
  zone: TimeZone,
  clock: () => number = Date.now,
  isCurrent: () => Promise<boolean> = async () => true,
): Promise<CalendarState> {
  const until = performance.now() + PATIENCE_MS;
  for (let isFirst = true; ; isFirst = false) {
    let claimedAt: number | null;
    try {
      claimedAt = store.claimReading(link.id, clock, isFirst);
    } catch (error) {
      return knownDespite(error, store, link.id);
    }
    if (claimedAt !== null) {
      // Asked once the reading is booked: signing out erases the link, then
      // the bookings. One of the two is always seen.
      try {
        if (!(await isCurrent())) throw new Problem("interrupted");
      } catch (error) {
        store.giveUpReading(link.id, claimedAt);
        throw error;
      }
      try {
        await readCalendar(store, link, zone, claimedAt, clock);
      } catch (error) {
        return knownDespite(error, store, link.id);
      }
    }
    const state = store.state(link.id);
    if (!state) throw new Problem("interrupted");
    if (!state.running || state.readAt !== null) return state;
    // Another agent is doing the very first reading: nothing to show before.
    // It is not waited for long, nor at all once its process is silent.
    if (!isGoingOn(state, clock()) || performance.now() > until) return state;
    await sleep(POLL_MS);
  }
}

/** Another process holds the file: what is in it is still worth telling. */
function knownDespite(error: unknown, store: Store, id: string): CalendarState {
  const state = isBusy(error) ? store.state(id) : null;
  if (!state || state.readAt === null) throw error;
  return { ...state, problem: new Problem("storeBusy") };
}

async function readCalendar(
  store: Store,
  link: DateSource,
  zone: TimeZone,
  now: number,
  clock: () => number,
): Promise<void> {
  let calendar: Calendar;
  let requests = 0;
  const count = () => {
    requests += 1;
    try {
      store.keepReading(link.id, now, requests, clock());
    } catch (error) {
      // Another process holds the file: the next request will say it.
      if (!isBusy(error)) throw error;
    }
  };
  try {
    calendar = await link.read(zone, count);
  } catch (error) {
    const problem =
      error instanceof Problem ? error : new Problem("unexpected");
    return store.saveFailure(link.id, now, problem);
  }
  store.saveReading(link.id, now, calendar, (known, previous) =>
    compare(known, calendar, { now, zone, link, previous }),
  );
}
