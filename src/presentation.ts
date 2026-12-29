import type { KnownEvent } from "./changes.ts";
import { clean } from "./cleaning.ts";
import { type DestinationState, nextTry } from "./deliveries.ts";
import type { Message, MessageItem } from "./destinations.ts";
import type { CalendarEvent } from "./ical.ts";
import type { Messages } from "./messages.ts";
import type { ProblemCode } from "./problem.ts";
import type { ReminderSettings } from "./reminder-settings.ts";
import type { Notice } from "./reminders.ts";
import type { CalendarState, DetectedChange } from "./store.ts";
import {
  addDays,
  type EventTime,
  instantOf,
  isAllDay,
  type TimeZone,
} from "./timezone.ts";
import type { Health, MoodleKey, Session } from "./vault.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const UNITS = { d: "day", h: "hour", m: "minute" } as const;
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

  deadlines(
    state: CalendarState,
    events: KnownEvent[],
    days: number,
    done: ReadonlySet<string> = new Set(),
  ): string {
    const upcoming = this.upcoming(events, days);
    const { noDeadlines, noReadableDeadlines } = this.#messages;
    const message = state.unreadable ? noReadableDeadlines : noDeadlines;
    return this.#answer(state, {
      message: upcoming.length === 0 ? message : undefined,
      deadlines: upcoming.slice(0, MAX_ITEMS).map((event) => ({
        id: event.id,
        ...this.#describe(event),
        done: done.has(event.uid) || undefined,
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

  /** What an agent shows when it is opened. */
  pending(state: CalendarState, notices: Notice[], notShown: number): string {
    const text = this.#messages;
    return this.#answer(state, {
      message: notices.length === 0 ? text.noReminders : undefined,
      reminders: notices.map(({ kind, event, before }) => ({
        id: event.id,
        change: kind === "due" ? undefined : text.kinds[kind],
        remaining: this.#remaining(event.start),
        ...this.#describe(event),
        before: before ? this.#period(before) : undefined,
        state: this.#noticeDoubt(state, kind, event),
      })),
      notShown: notShown ? text.notShown(notShown) : undefined,
    });
  }

  /** The title lets the user see that it is the right one. */
  marked(state: CalendarState, event: KnownEvent, isDone: boolean): string {
    const { markedDone, markedNotDone } = this.#messages;
    return this.#answer(state, {
      message: isDone ? markedDone : markedNotDone,
      deadline: { id: event.id, ...this.#describe(event) },
    });
  }

  /** What is sent to the user. */
  message(state: CalendarState, notices: Notice[]): Message {
    const text = this.#messages;
    const failure = this.#failure(state);
    return {
      title: text.remindersCount(notices.length),
      items: notices.map(({ kind, event, before }): MessageItem => {
        const remaining = this.#remaining(event.start);
        return {
          title: clean(event.title, MAX_TITLE),
          course: clean(event.course, MAX_TITLE),
          about: capitalize(
            kind === "due" ? remaining : `${text.kinds[kind]}, ${remaining}`,
          ),
          when: this.#period(event),
          before: before ? text.dateBefore(this.#period(before)) : "",
          doubt: this.#noticeDoubt(state, kind, event) ?? "",
        };
      }),
      notes: failure ? [failure] : [],
    };
  }

  /** How the user has chosen to be reminded. */
  reminders({ before, changes, quiet, destinations }: ReminderSettings): string {
    const text = this.#messages;
    const delays = before.map((delay) =>
      new Intl.NumberFormat(text.locale, {
        style: "unit",
        unit: UNITS[delay.slice(-1) as keyof typeof UNITS],
        unitDisplay: "long",
      }).format(Number.parseInt(delay, 10)),
    );
    return [
      delays.length > 0 ? text.remindBefore(delays.join(", ")) : text.noDelays,
      changes ? text.changesTold : text.changesNotTold,
      quiet ? text.quietHours(quiet.from, quiet.to) : text.noQuietHours,
      destinations.length > 0
        ? text.remindIn(destinations.join(", "))
        : text.noDestination,
    ].join(" ");
  }

  destination(name: string, state: DestinationState | null): string {
    const text = this.#messages;
    if (!state?.checkedAt) return text.neverChecked(name);
    const { checkedAt, sentAt, failures, problem } = state;
    const next = nextTry(state);
    const explain = text.problems[problem?.code as ProblemCode];
    return [
      sentAt === null
        ? text.nothingSent(name)
        : text.lastSent(name, this.#readable(sentAt)),
      ...(problem && explain
        ? [
            text.sendingFails(failures, explain(problem.detail)),
            next === null
              ? text.noMoreTries
              : text.nextTry(this.#readable(next)),
          ]
        : []),
      text.lastPass(this.#readable(checkedAt)),
    ].join(" ");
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

  #noticeDoubt(
    state: CalendarState,
    kind: Notice["kind"],
    event: KnownEvent,
  ): string | undefined {
    return kind === "missing"
      ? this.#messages.missingAlert
      : this.#doubt(state, event);
  }

  /** Like "in 3 hours". The exact date is always next to it. */
  #remaining(start: EventTime): string {
    const left = instantOf(start, this.#zone) - this.#now;
    const say = (
      count: number,
      unit: Intl.RelativeTimeFormatUnit,
      numeric: "auto" | "always" = "always",
    ) =>
      new Intl.RelativeTimeFormat(this.#messages.locale, { numeric }).format(
        count,
        unit,
      );
    // A whole day has no time: it starts tomorrow, not in 5 hours.
    if (isAllDay(start)) return say(Math.ceil(left / DAY_MS), "day", "auto");
    // Rounded: a reminder can leave some minutes after its time.
    if (left >= 47 * HOUR_MS) return say(Math.round(left / DAY_MS), "day");
    if (left >= 90 * MINUTE_MS) return say(Math.round(left / HOUR_MS), "hour");
    return say(Math.max(1, Math.round(left / MINUTE_MS)), "minute");
  }

  /** Its date, up to the end if it lasts. */
  #period({ start, end }: CalendarEvent): string {
    const last = lastOf(end);
    const from = this.#readable(start);
    return last && last !== start ? `${from} → ${this.#readable(last)}` : from;
  }

  #describe(event: CalendarEvent): object {
    const { start } = event;
    const last = lastOf(event.end);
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

/** iCal ends whole days on the day after: gives the last one instead. */
function lastOf(end: EventTime | null): EventTime | null {
  return end && isAllDay(end) ? addDays(end, -1) : end;
}

function capitalize(text: string): string {
  return text.charAt(0).toLocaleUpperCase() + text.slice(1);
}

/**
 * The last good reading did not have it, without proving that it is gone. A
 * clock set back can date that reading before the time the event was seen.
 */
function isUnconfirmed(state: CalendarState, event: KnownEvent): boolean {
  return state.readAt !== null && event.seenAt !== state.readAt;
}
