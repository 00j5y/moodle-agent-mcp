import type { KnownEvent } from "./changes.ts";
import type { CalendarEvent } from "./ical.ts";
import type { Messages } from "./messages.ts";
import type { ProblemCode } from "./problem.ts";
import type { CalendarState, DetectedChange } from "./store.ts";
import {
  addDays,
  type EventTime,
  instantOf,
  isAllDay,
  type TimeZone,
} from "./timezone.ts";
import type { Health, MoodleKey, Session } from "./vault.ts";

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
    const { noDeadlines, noReadableDeadlines } = this.#messages;
    const message = state.unreadable ? noReadableDeadlines : noDeadlines;
    return this.#answer(state, {
      message: upcoming.length === 0 ? message : undefined,
      deadlines: upcoming.slice(0, MAX_ITEMS).map((event) => ({
        ...this.#describe(event),
        description: clean(event.description, MAX_DESCRIPTION) || undefined,
        state: this.#doubt(state, event),
      })),
      notShown: Math.max(0, upcoming.length - MAX_ITEMS) || undefined,
    });
  }

  changes(state: CalendarState, changes: DetectedChange[]): string {
    const { kinds, noChanges, noVisibleChanges, onlyReference } =
      this.#messages;
    const nothing = state.unreadable ? noVisibleChanges : noChanges;
    const message =
      state.firstReadAt === state.readAt ? onlyReference : nothing;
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
    const upcoming = this.upcoming(present);
    const unconfirmed = upcoming.filter((event) => isUnconfirmed(state, event));
    return [
      this.#failure(state) ?? text.connected,
      text.lastRead(this.#readable(state.readAt ?? this.#now)),
      present.length > 0 || state.unreadable
        ? text.known(upcoming.length)
        : text.emptyCalendar,
      ...(unconfirmed.length > 0
        ? [text.unconfirmedCount(unconfirmed.length)]
        : []),
      ...(state.unreadable ? [text.unreadable(state.unreadable)] : []),
      text.timezone(this.#zone.name),
      text.dataFile(path),
    ].join("\n");
  }

  session(session: Session | undefined): string {
    const { moodleSession, sessionNotSet } = this.#messages;
    if (!session) return sessionNotSet;
    return this.#connection(moodleSession, session.site, session.health);
  }

  key(key: MoodleKey | undefined): string {
    const { moodleKey, keyNotSet } = this.#messages;
    if (!key) return keyNotSet;
    return this.#connection(moodleKey, key.site, key.health);
  }

  /** Its state, the date of the last check and what to do. */
  #connection(name: string, site: string, health: Health): string {
    const { connection, active, expired, failing } = this.#messages;
    const { lastCheck, lastSuccess } = this.#messages;
    const { attemptedAt, okAt, problem } = health;
    const isOver =
      problem?.code === "sessionExpired" || problem?.code === "keyRefused";
    const explain = this.#messages.problems[problem?.code as ProblemCode];
    return [
      connection(name, site, problem ? (isOver ? expired : failing) : active),
      ...(problem && explain ? [explain(problem.detail)] : []),
      lastCheck(this.#readable(attemptedAt)),
      ...(problem && okAt !== null ? [lastSuccess(this.#readable(okAt))] : []),
    ].join(" ");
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

  /** Why a date may not hold any more. */
  #doubt(state: CalendarState, event: KnownEvent): string | undefined {
    if (event.missingSince !== null) return this.#messages.missing;
    return isUnconfirmed(state, event) ? this.#messages.unconfirmed : undefined;
  }

  #describe(event: CalendarEvent): object {
    const { start, end } = event;
    // iCal ends whole days on the day after: show the last one instead.
    const last = end && isAllDay(end) ? addDays(end, -1) : end;
    return {
      title: clean(event.title, MAX_TITLE),
      course: clean(event.course, MAX_TITLE) || undefined,
      when: this.#readable(start),
      start: this.#precise(start),
      end: last ? this.#precise(last) : undefined,
    };
  }

  #endOf({ start, end }: CalendarEvent): number {
    // A whole day lasts 23 or 25 hours when the clocks change.
    const until = end ?? (isAllDay(start) ? addDays(start, 1) : start);
    return instantOf(until, this.#zone);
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

/**
 * The last good reading did not have it, without proving that it is gone. A
 * clock set back can date that reading before the time the event was seen.
 */
function isUnconfirmed(state: CalendarState, event: KnownEvent): boolean {
  return state.readAt !== null && event.seenAt !== state.readAt;
}

/** Only changes how the character before them looks, as in some emojis. */
const VARIATIONS = /\p{Variation_Selector}/gu;
/** Invisible or blank, but Unicode does not count the last two as such. */
const INVISIBLE =
  /[^\P{C}\n]|\p{Z}|\p{Default_Ignorable_Code_Point}|[\u2800\u{1d159}]/gu;

/** Drops invisible characters, which can hide text from the user. */
function clean(text: string, maxLength: number): string {
  const visible = text.replace(VARIATIONS, "").replace(INVISIBLE, " ");
  const characters = [...visible.trim()];
  return characters.length > maxLength
    ? `${characters.slice(0, maxLength).join("")}…`
    : characters.join("");
}
