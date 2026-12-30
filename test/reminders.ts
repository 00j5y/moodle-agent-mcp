import { CalendarLink } from "../src/calendar-link.ts";
import type { Destination } from "../src/destinations.ts";
import { type Options, type Report, remind } from "../src/engine.ts";
import { messagesFor } from "../src/messages.ts";
import { Presentation } from "../src/presentation.ts";
import { updateCalendar } from "../src/reading.ts";
import type { Message } from "../src/reminder-message.ts";
import type { ReminderSettings } from "../src/reminder-settings.ts";
import type { Calendar } from "../src/status.ts";
import { Store } from "../src/store.ts";
import { TimeZone } from "../src/timezone.ts";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** The engine, with the time and the destinations a test wants. */
export interface Setting {
  file: string;
  calendarUrl: string;
  now: () => number;
  zone?: string;
  /** How long to wait for another program that holds the file. */
  waitMs?: number;
}

/** One pass of the engine, which opens the file like a new program. */
export function pass(
  setting: Setting,
  destinations: Destination[],
  settings: Partial<ReminderSettings> = {},
  options: Options = {},
): Promise<Report[]> {
  const chosen: ReminderSettings = {
    before: ["7d", "2d", "3h"],
    changes: true,
    quiet: null,
    destinations: [],
    ...settings,
  };
  return withDates(setting, (calendar) =>
    remind(calendar, chosen, destinations, { clock: setting.now, ...options }),
  );
}

export function withDates<T>(
  { file, calendarUrl, now, zone = "Europe/Paris", waitMs }: Setting,
  use: (calendar: Calendar) => T | Promise<T>,
): Promise<T> {
  const link = new CalendarLink(calendarUrl);
  const { id, dropsFutureDates } = link;
  const place = new TimeZone(zone);
  return Store.use(
    file,
    async (store) => {
      const state = await updateCalendar(store, link, place, now);
      return use({
        store,
        state,
        id,
        link,
        dropsFutureDates,
        zone: place,
        now: now(),
        present: new Presentation(messagesFor("en"), place, now(), link),
      });
    },
    waitMs,
  );
}

/**
 * When to pass, from `start` on: at a regular pace, and around each time in
 * `dues`, a minute before, at that time, and 3 minutes after, when the engine
 * no longer waits for a program that is still sending. Something sent early,
 * late or twice is seen around these times. What could leave for a short while
 * only, between two passes, is not: the pace must suit what the test watches.
 */
export function passTimes(
  start: number,
  everyMs: number,
  forMs: number,
  dues: number[] = [],
): number[] {
  const times = dues.flatMap((due) => [due - MINUTE, due, due + 3 * MINUTE]);
  for (let after = everyMs; after <= forMs; after += everyMs) {
    times.push(start + after);
  }
  return [...new Set(times)].sort((a, b) => a - b);
}

/** A destination that keeps what it is sent. */
export class Inbox implements Destination {
  readonly name: string;
  readonly messages: Message[] = [];
  /** What happens each time, before the message is kept. */
  act: (signal: AbortSignal) => Promise<void> | void = () => {};

  constructor(name = "inbox") {
    this.name = name;
  }

  async send(message: Message, signal: AbortSignal): Promise<void> {
    await this.act(signal);
    this.messages.push(message);
  }

  /** What came since the last time: one list for each message. */
  take(): string[][] {
    return this.messages
      .splice(0)
      .map(({ items }) =>
        items.map(({ title, about }) => `${title}: ${about}`),
      );
  }
}
