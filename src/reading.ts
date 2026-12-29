import { setTimeout as sleep } from "node:timers/promises";
import type { CalendarLink } from "./calendar-link.ts";
import { compare } from "./changes.ts";
import { type Calendar, parseCalendar } from "./ical.ts";
import { Problem } from "./problem.ts";
import type { CalendarState, Store } from "./store.ts";
import type { TimeZone } from "./timezone.ts";

const POLL_MS = 200;

/**
 * Reads the calendar again if the last reading is old enough. A failed reading
 * keeps what was known: the state then says what went wrong.
 */
export async function updateCalendar(
  store: Store,
  link: CalendarLink,
  zone: TimeZone,
  clock: () => number = Date.now,
): Promise<CalendarState> {
  for (;;) {
    const claimedAt = store.claimReading(link.id, clock);
    if (claimedAt !== null) await readCalendar(store, link, zone, claimedAt);
    const state = store.state(link.id);
    if (!state) throw new Problem("unexpected");
    // Another agent is doing the very first reading: nothing to show before.
    if (!state.running || state.readAt !== null) return state;
    await sleep(POLL_MS);
  }
}

async function readCalendar(
  store: Store,
  link: CalendarLink,
  zone: TimeZone,
  now: number,
): Promise<void> {
  let calendar: Calendar;
  try {
    calendar = parseCalendar(await link.download(), zone);
  } catch (error) {
    const problem =
      error instanceof Problem ? error : new Problem("unexpected");
    return store.saveFailure(link.id, now, problem);
  }
  const { dropsFutureDates } = link;
  store.saveReading(link.id, now, calendar, (known) =>
    compare(known, calendar, { now, zone, dropsFutureDates }),
  );
}
