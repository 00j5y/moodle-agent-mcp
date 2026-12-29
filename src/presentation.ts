import type { KnownEvent } from "./changes.ts";
import type { CalendarEvent } from "./ical.ts";
import type { Messages } from "./messages.ts";
import type { CalendarState, DetectedChange } from "./store.ts";
import {
  type EventTime,
  instantOf,
  isAllDay,
  type TimeZone,
} from "./timezone.ts";

const DAY_MS = 86_400_000;
const MAX_ITEMS = 50;
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 500;

/** Turns what the store knows into what an agent reads. */
export class Presentation {
  readonly #messages: Messages;
  readonly #zone: TimeZone;
  readonly #now: number;

  constructor(messages: Messages, zone: TimeZone, now: number) {
    this.#messages = messages;
    this.#zone = zone;
    this.#now = now;
  }

  /** Dates that are not over, soonest first. */
  upcoming(events: KnownEvent[], days = Infinity): KnownEvent[] {
    const start = (event: KnownEvent) => instantOf(event.start, this.#zone);
    return events
      .filter(
        (event) =>
          this.#endOf(event) > this.#now &&
          start(event) <= this.#now + days * DAY_MS,
      )
      .sort((a, b) => start(a) - start(b));
  }

  deadlines(state: CalendarState, events: KnownEvent[], days: number): string {
    const upcoming = this.upcoming(events, days);
    return this.#answer(state, {
      message: upcoming.length === 0 ? this.#messages.noDeadlines : undefined,
      deadlines: upcoming.slice(0, MAX_ITEMS).map((event) => ({
        ...this.#describe(event),
        description: clean(event.description, MAX_DESCRIPTION) || undefined,
        state: event.missingSince === null ? undefined : this.#messages.missing,
      })),
      notShown: Math.max(0, upcoming.length - MAX_ITEMS) || undefined,
    });
  }

  changes(state: CalendarState, changes: DetectedChange[]): string {
    const { kinds, noChanges, onlyReference } = this.#messages;
    const message =
      state.firstReadAt === state.readAt ? onlyReference : noChanges;
    return this.#answer(state, {
      watchedSince: this.#zone.toIso(state.firstReadAt ?? this.#now),
      message: changes.length === 0 ? message : undefined,
      changes: changes.slice(0, MAX_ITEMS).map((change) => ({
        change: kinds[change.kind],
        detectedAt: this.#zone.toIso(change.detectedAt),
        before:
          change.before && change.kind !== "returned"
            ? this.#describe(change.before)
            : undefined,
        after: change.after ? this.#describe(change.after) : undefined,
        state: change.kind === "missing" ? this.#messages.missing : undefined,
      })),
      notShown: Math.max(0, changes.length - MAX_ITEMS) || undefined,
    });
  }

  status(state: CalendarState, events: KnownEvent[], path: string): string {
    const text = this.#messages;
    const present = events.filter(({ missingSince }) => missingSince === null);
    return [
      this.#failure(state) ?? text.connected,
      text.lastRead(this.#readable(state.readAt ?? this.#now)),
      present.length > 0
        ? text.known(this.upcoming(present).length)
        : text.emptyCalendar,
      ...(state.unreadable ? [text.unreadable(state.unreadable)] : []),
      text.timezone(this.#zone.name),
      text.dataFile(path),
    ].join("\n");
  }

  /** JSON keeps texts from Moodle inside quotes: they cannot fake the rest. */
  #answer(state: CalendarState, content: object): string {
    const { dataNotice, unreadable } = this.#messages;
    const readAt = state.readAt ?? this.#now;
    return JSON.stringify(
      {
        notice: dataNotice,
        readAt: this.#zone.toIso(readAt),
        minutesSinceRead: Math.max(
          0,
          Math.round((this.#now - readAt) / 60_000),
        ),
        timezone: this.#zone.name,
        warning: this.#failure(state),
        leftOut: state.unreadable ? unreadable(state.unreadable) : undefined,
        ...content,
      },
      null,
      1,
    );
  }

  #failure({ problem, readAt }: CalendarState): string | undefined {
    if (!problem || readAt === null) return undefined;
    return this.#messages.oldData(
      this.#messages.problems[problem.code](problem.detail),
      this.#readable(readAt),
    );
  }

  #describe(event: CalendarEvent): object {
    const { start, end } = event;
    // iCal ends whole days on the day after: show the last one instead.
    const last =
      end && isAllDay(end)
        ? new Date(Date.parse(end) - DAY_MS).toISOString().slice(0, 10)
        : end;
    return {
      title: clean(event.title, MAX_TITLE),
      course: clean(event.course, MAX_TITLE) || undefined,
      when: this.#readable(start),
      start: this.#precise(start),
      end: last ? this.#precise(last) : undefined,
    };
  }

  #endOf({ start, end }: CalendarEvent): number {
    if (end) return instantOf(end, this.#zone);
    return instantOf(start, this.#zone) + (isAllDay(start) ? DAY_MS : 0);
  }

  #precise(time: EventTime): string {
    return isAllDay(time) ? time : this.#zone.toIso(Date.parse(time));
  }

  #readable(time: EventTime | number): string {
    const allDay = typeof time === "string" && isAllDay(time);
    return new Intl.DateTimeFormat(this.#messages.locale, {
      timeZone: allDay ? "UTC" : this.#zone.name,
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      ...(!allDay && { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
    }).format(new Date(time));
  }
}

/** Drops invisible characters, which can hide text from the user. */
function clean(text: string, maxLength: number): string {
  const characters = [...text.replace(/[^\P{C}\n]/gu, " ").trim()];
  return characters.length > maxLength
    ? `${characters.slice(0, maxLength).join("")}…`
    : characters.join("");
}
