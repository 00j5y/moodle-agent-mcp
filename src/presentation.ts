import { createHash, randomUUID } from "node:crypto";
import type { KnownEvent } from "./changes.ts";
import { clean, cleanLine, isCut } from "./cleaning.ts";
import type { DateSource } from "./date-source.ts";
import { type DestinationState, nextTry } from "./deliveries.ts";
import type { Refusal } from "./engine.ts";
import type { CalendarEvent } from "./ical.ts";
import type { Messages } from "./messages.ts";
import { isFinal, Problem, type ProblemCode } from "./problem.ts";
import { type Message, type MessageItem, quote } from "./reminder-message.ts";
import type { ReminderSettings } from "./reminder-settings.ts";
import type { Notice } from "./reminders.ts";
import { READ_EVERY_MS, REQUEST_EVERY_MS } from "./spacing.ts";
import { type CalendarState, type DetectedChange, isGoingOn } from "./store.ts";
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
const MAX_REFUSED = 5;
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 500;

/** What an agent reads of a date. */
interface Described {
  title: string;
  course: string | undefined;
  when: string;
  start: string;
  end: string | undefined;
  description: string | undefined;
  wholeTextAt: string | undefined;
}

/** Turns what the store knows into what an agent reads. */
/** Whether there are dates that the last reading could not give. */
function lacksDates({ unreadable, incomplete }: CalendarState): boolean {
  return unreadable > 0 || incomplete;
}

export class Presentation {
  readonly #messages: Messages;
  readonly #zone: TimeZone;
  readonly #now: number;
  readonly #link: DateSource | null;

  /** Dates come with the `link` of their calendar. */
  constructor(
    messages: Messages,
    zone: TimeZone,
    now: number,
    link: DateSource | null = null,
  ) {
    this.#messages = messages;
    this.#zone = zone;
    this.#now = now;
    this.#link = link;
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
    const message = state.incomplete
      ? this.#messages.incomplete
      : state.unreadable
        ? noReadableDeadlines
        : noDeadlines;
    const deadlines = upcoming.slice(0, MAX_ITEMS).map((event) => ({
      id: event.id,
      ...this.#describe(event, event.description),
      done: done.has(event.uid) || undefined,
      state: this.#doubt(event),
    }));
    return this.#answer(state, {
      message: upcoming.length === 0 ? message : undefined,
      cut: this.#cutIn(deadlines),
      deadlines,
      notShown: Math.max(0, upcoming.length - MAX_ITEMS) || undefined,
    });
  }

  changes(state: CalendarState, changes: DetectedChange[]): string {
    const { kinds, noChanges, noVisibleChanges, onlyReference } =
      this.#messages;
    const nothing = lacksDates(state) ? noVisibleChanges : noChanges;
    const message =
      state.firstReadAt === state.readAt ? onlyReference : nothing;
    const shown = changes.slice(0, MAX_ITEMS).map((change) => ({
      change: kinds[change.kind],
      detectedAt: this.#zone.toIso(change.detectedAt),
      before:
        change.before && change.kind !== "returned"
          ? this.#describe(change.before)
          : undefined,
      after: change.after ? this.#describe(change.after) : undefined,
      state: change.kind === "missing" ? this.#messages.missing : undefined,
    }));
    return this.#answer(state, {
      watchedSince: this.#zone.toIso(state.firstReadAt ?? this.#now),
      message: changes.length === 0 ? message : undefined,
      cut: this.#cutIn(shown.flatMap(({ before, after }) => [before, after])),
      changes: shown,
      notShown: Math.max(0, changes.length - MAX_ITEMS) || undefined,
    });
  }

  /** What an agent shows when it is opened. */
  pending(state: CalendarState, notices: Notice[], notShown: number): string {
    const text = this.#messages;
    const reminders = notices.map(({ kind, event, before }) => ({
      id: event.id,
      change: kind === "due" ? undefined : text.kinds[kind],
      remaining: this.#remaining(event.start),
      ...this.#describe(event),
      before: before ? this.#period(before) : undefined,
      state: this.#noticeDoubt(kind, event),
    }));
    return this.#answer(state, {
      message: notices.length === 0 ? text.noReminders : undefined,
      cut: this.#cutIn(reminders),
      reminders,
      notShown: notShown ? text.notShown(notShown) : undefined,
    });
  }

  /** The title lets the user see that it is the right one. */
  marked(state: CalendarState, event: KnownEvent, isDone: boolean): string {
    const { markedDone, markedNotDone } = this.#messages;
    const deadline = { id: event.id, ...this.#describe(event) };
    return this.#answer(state, {
      message: isDone ? markedDone : markedNotDone,
      cut: this.#cutIn([deadline]),
      deadline,
    });
  }

  /** What is sent to the user. */
  message(state: CalendarState, notices: Notice[]): Message {
    const text = this.#messages;
    const items = notices.map(({ kind, event, before }): MessageItem => {
      const remaining = this.#remaining(event.start);
      return {
        title: cleanLine(event.title, MAX_TITLE),
        course: cleanLine(event.course, MAX_TITLE),
        about: capitalize(
          kind === "due" ? remaining : `${text.kinds[kind]}, ${remaining}`,
        ),
        when: this.#period(event),
        before: before ? text.dateBefore(this.#period(before)) : "",
        doubt: this.#noticeDoubt(kind, event) ?? "",
      };
    });
    const notes = [
      items.some(hasCut) ? text.namesCut : undefined,
      this.#failure(state),
    ];
    const told = notices.map(({ kind, event, told }) => [kind, event.id, told]);
    return {
      id: createHash("sha256").update(JSON.stringify(told)).digest("hex"),
      title: text.remindersCount(notices.length),
      items,
      notes: notes.filter((note) => note !== undefined),
    };
  }

  /** Titles come from Moodle: only for the screen of the user. */
  refused(name: string, refusals: Refusal[], hasTitles: boolean): string[] {
    const text = this.#messages;
    const say = (group: Refusal[], next: string): string[] => {
      if (group.length === 0) return [];
      const which = group.slice(0, MAX_REFUSED).map(({ notice }) => {
        const { event } = notice;
        const when = this.#period(event);
        return hasTitles
          ? `${quote(cleanLine(event.title, MAX_TITLE))} (${when})`
          : when;
      });
      const more = group.length - which.length;
      if (more > 0) which.push(text.andMore(more));
      const reasons = group.map(({ problem }) =>
        text.problems[problem.code](problem.detail),
      );
      const said = text.refused(name, which.join("; "));
      return [[said, ...new Set(reasons), next].join(" ")];
    };
    return [
      ...say(
        refusals.filter(({ isLast }) => !isLast),
        text.refusedNext(name),
      ),
      ...say(
        refusals.filter(({ isLast }) => isLast),
        text.refusedLast(name),
      ),
    ];
  }

  date(instant: number): string {
    return this.#readable(instant);
  }

  /** An invented reminder, to try a destination out. */
  sample(): Message {
    const text = this.#messages;
    const hour = Math.ceil((this.#now + 2 * DAY_MS) / HOUR_MS) * HOUR_MS;
    const start = new Date(hour).toISOString();
    return {
      id: randomUUID(),
      title: text.remindersCount(1),
      items: [
        {
          title: text.sampleTitle,
          course: text.sampleCourse,
          about: capitalize(this.#remaining(start)),
          when: this.#readable(start),
          before: "",
          doubt: "",
        },
      ],
      notes: [text.sampleNote],
    };
  }

  /** How the user has chosen to be reminded. */
  reminders({
    before,
    changes,
    quiet,
    destinations,
  }: ReminderSettings): string {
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
      text.lastPass(this.#readable(checkedAt)),
      // Last: it can end with a command to type.
      ...(problem && explain
        ? [
            next === null
              ? text.noMoreTries
              : text.nextTry(this.#readable(next)),
            text.sendingFails(failures, explain(problem.detail)),
            // A refusal already says how to correct it.
            ...(next !== null || isFinal(problem) ? [] : [text.tryAgain(name)]),
          ]
        : []),
    ].join(" ");
  }

  status(state: CalendarState, events: KnownEvent[], path: string): string {
    const text = this.#messages;
    const present = events.filter(({ missingSince }) => missingSince === null);
    const upcoming = this.upcoming(present);
    const unconfirmed = upcoming.filter(({ isAbsent }) => isAbsent);
    return [
      this.#failure(state) ?? text.connected,
      text.lastRead(this.#readable(state.readAt ?? this.#now)),
      present.length > 0 || lacksDates(state)
        ? text.known(upcoming.length)
        : text.emptyCalendar,
      ...(unconfirmed.length > 0
        ? [text.unconfirmedCount(unconfirmed.length)]
        : []),
      ...(state.unreadable ? [text.unreadable(state.unreadable)] : []),
      ...(state.incomplete ? [text.incomplete] : []),
      ...this.#spacedOut(state),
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
    const { dataNotice, unreadable, incomplete } = this.#messages;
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
        incomplete: state.incomplete ? incomplete : undefined,
        readLessOften: this.#spacedOut(state)[0],
        ...content,
      },
      null,
      1,
    );
  }

  /** Why there is no date to show while the first reading is not over. */
  notReadYet(state: CalendarState): Problem {
    if (isGoingOn(state, this.#now)) return new Problem("notReadYet");
    const next = state.attemptedAt + state.requests * REQUEST_EVERY_MS;
    return new Problem("notReadYet", this.#readable(next));
  }

  /** Said when a reading takes so many pages that the next one waits. */
  #spacedOut({ requests }: CalendarState): string[] {
    const wait = requests * REQUEST_EVERY_MS;
    if (wait <= READ_EVERY_MS) return [];
    return [this.#messages.spacedOut(Math.ceil(wait / 60_000))];
  }

  #failure({ problem, readAt }: CalendarState): string | undefined {
    if (!problem || readAt === null) return undefined;
    return this.#messages.oldData(
      this.#messages.problems[problem.code](problem.detail),
      this.#readable(readAt),
    );
  }

  /** Why a date may not hold any more. */
  #doubt({ missingSince, isAbsent }: KnownEvent): string | undefined {
    if (missingSince !== null) return this.#messages.missing;
    // It was not there, which does not prove that it is gone.
    return isAbsent ? this.#messages.unconfirmed : undefined;
  }

  #noticeDoubt(kind: Notice["kind"], event: KnownEvent): string | undefined {
    return kind === "missing"
      ? this.#messages.missingAlert
      : this.#doubt(event);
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

  /** A `description` is only shown when it is given. */
  #describe(event: CalendarEvent, description = ""): Described {
    const { start } = event;
    const last = lastOf(event.end);
    const texts = {
      title: clean(event.title, MAX_TITLE),
      course: clean(event.course, MAX_TITLE) || undefined,
      description: clean(description, MAX_DESCRIPTION) || undefined,
    };
    const page = () => this.#link?.pageOf(instantOf(start, this.#zone));
    return {
      title: texts.title,
      course: texts.course,
      when: this.#readable(start),
      start: this.#precise(start),
      end: last ? this.#precise(last) : undefined,
      description: texts.description,
      wholeTextAt: hasCut(texts) ? page() : undefined,
    };
  }

  /** A date or an instruction can be in the part that is not shown. */
  #cutIn(shown: (Described | undefined)[]): string | undefined {
    const isAnyCut = shown.some((date) => date && hasCut(date));
    return isAnyCut ? this.#messages.datesCut : undefined;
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

function hasCut(shown: Partial<Described>): boolean {
  const { title = "", course = "", description = "" } = shown;
  return (
    isCut(title, MAX_TITLE) ||
    isCut(course, MAX_TITLE) ||
    isCut(description, MAX_DESCRIPTION)
  );
}

/** iCal ends whole days on the day after: gives the last one instead. */
function lastOf(end: EventTime | null): EventTime | null {
  return end && isAllDay(end) ? addDays(end, -1) : end;
}

function capitalize(text: string): string {
  return text.charAt(0).toLocaleUpperCase() + text.slice(1);
}
