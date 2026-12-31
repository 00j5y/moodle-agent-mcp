import { createHash } from "node:crypto";
import type { Connections } from "./connections.ts";
import type { CalendarMonth, CalendarPage, PageEvent } from "./course-page.ts";
import type { DateSource } from "./date-source.ts";
import { dayPage } from "./day-page.ts";
import { type Calendar, type CalendarEvent, decodeHtml } from "./ical.ts";
import type { Pace } from "./pace.ts";
import { readMoodle } from "./page-reader.ts";
import { Problem } from "./problem.ts";
import { ask, isForVisitors } from "./session.ts";
import { MoodleSite } from "./site.ts";
import type { Session } from "./vault.ts";

const DAY_S = 86_400;
const LOOKAHEAD_DAYS = 365;
/**
 * For one reading: far more than a year of dates needs, and few enough for the
 * readings and visits of a day to stay under 1,500 requests.
 */
const MAX_REQUESTS = 180;
/** What one reading may fail on and still give the other dates. */
const UNREADABLE = ["pageUnknown", "pageTooHeavy", "notAllowed"];

/**
 * The dates as the calendar pages of Moodle show them to the user, for those
 * who have no export link. Only GET requests, one at a time.
 */
export class SessionDates implements DateSource {
  readonly isSession = true;
  readonly id: string;
  readonly site: string;
  readonly dropsFutureDates = false;
  readonly lookaheadMs = LOOKAHEAD_DAYS * DAY_S * 1000;
  readonly #signedInAt: number;
  readonly #connections: Connections;
  readonly #pace: Pace;
  readonly #secrets: string[];
  #onRequest: (() => void) | undefined;
  #incomplete = false;
  #asked = 0;

  constructor(session: Session, connections: Connections, pace: Pace) {
    this.site = session.site;
    this.id = createHash("sha256")
      .update(`session ${session.site}`)
      .digest("hex");
    this.#signedInAt = session.signedInAt;
    this.#connections = connections;
    this.#pace = pace;
    this.#secrets = session.cookies.map(({ value }) => value);
  }

  async read(_?: unknown, onRequest?: () => void): Promise<Calendar> {
    this.#onRequest = onRequest;
    this.#incomplete = false;
    this.#asked = 0;
    const hide = await this.#connections.secretHider();
    const events = new Map<number, PageEvent>();
    const from = Math.floor(Date.now() / 1000);
    const limit = from + LOOKAHEAD_DAYS * DAY_S;
    const unreadable = await this.#collect(events, from, limit);
    const host = this.site.replace(/^\w+:\/\//, "");
    return {
      events: [...events.values()]
        .filter(({ start }) => start <= limit)
        .map((event) => toEvent(event, host, hide)),
      unreadable,
      incomplete: this.#incomplete,
    };
  }

  /**
   * Fills `events` with the dates, and returns how many are known to be
   * missing: a date is never left out without being counted, or the list
   * being called incomplete when the limit of requests stops the reading.
   *
   * The "upcoming events" page shows as many dates as the account asks for,
   * which is not known here, from a whole hour on, the oldest start first.
   * A page with fewer dates than another is therefore the last one.
   */
  async #collect(
    events: Map<number, PageEvent>,
    from: number,
    limit: number,
  ): Promise<number> {
    let unreadable = 0;
    let full = 0;
    let time = from;
    while (time <= limit) {
      if (this.#asked >= MAX_REQUESTS) {
        this.#incomplete = true;
        break;
      }
      let page: CalendarPage;
      try {
        page = await this.#page("upcoming", time);
      } catch (error) {
        if (events.size === 0 || !isUnreadable(error)) throw error;
        return unreadable + 1;
      }
      unreadable = Math.max(unreadable, page.unreadable);
      const shown = page.events.length + page.unreadable;
      if (shown === 0) break;
      const isNew = add(events, page.events);
      if (shown < full) break;
      full = shown;
      const starts = page.events.map(({ start }) => start);
      const last = Math.max(time, ...starts);
      if (isNew) {
        time = last;
        continue;
      }
      // Every place is taken by a date already under way: no later hour
      // would show what comes after them.
      if (starts.every((start) => start < time)) {
        return Math.max(unreadable, await this.#byMonth(events, time, limit));
      }
      // One hour can have more dates than a page: only its day shows them all.
      unreadable += await this.#day(events, last);
      time = last - (last % 3600) + 3600;
    }
    return unreadable;
  }

  /**
   * The months list every date, without its times: the page of its day then
   * gives them. Returns how many could not be had.
   */
  async #byMonth(
    events: Map<number, PageEvent>,
    from: number,
    limit: number,
  ): Promise<number> {
    let failed = await this.#day(events, from);
    const listed = new Map<number, number>();
    for (let month = from; month <= limit; ) {
      let days: CalendarMonth["days"];
      try {
        ({ days } = await this.#month(month));
      } catch (error) {
        if (!isUnreadable(error)) throw error;
        failed += 1;
        break;
      }
      for (const { time, ids } of days) {
        if (time + DAY_S <= from || time > limit) continue;
        for (const id of ids) if (!listed.has(id)) listed.set(id, time);
      }
      // A day and a half after the last day: the next month, whatever the
      // change of hour.
      const next = (days.at(-1)?.time ?? limit) + 1.5 * DAY_S;
      if (next <= month) break;
      month = next;
    }
    let missing = 0;
    for (const [id, time] of listed) {
      if (events.has(id)) continue;
      if (this.#asked >= MAX_REQUESTS) {
        this.#incomplete = true;
        break;
      }
      await this.#day(events, time);
      if (!events.has(id)) missing += 1;
    }
    return Math.max(failed, missing);
  }

  /** Adds all the dates of one day. Returns 1 if its page was not understood. */
  async #day(events: Map<number, PageEvent>, time: number): Promise<number> {
    try {
      const page = await this.#page("day", time);
      add(events, page.events);
      return page.unreadable > 0 ? 1 : 0;
    } catch (error) {
      if (!isUnreadable(error)) throw error;
      return 1;
    }
  }

  hideIn(text: string): string {
    return this.#secrets.reduce(
      (clean, secret) => clean.replaceAll(secret, "[…]"),
      text,
    );
  }

  pageOf(startMs: number): string {
    return dayPage(this.site, startMs);
  }

  async #page(view: "upcoming" | "day", time: number) {
    const [site, html] = await this.#view(view, time);
    return readMoodle("calendar", site, html);
  }

  async #month(time: number) {
    const [site, html] = await this.#view("month", time);
    return readMoodle("calendarMonth", site, html);
  }

  async #view(view: "upcoming" | "day" | "month", time: number) {
    this.#asked += 1;
    const site = new MoodleSite(this.site);
    const url = site.page("/calendar/view.php");
    url.searchParams.set("view", view);
    url.searchParams.set("time", `${time}`);
    if (view === "upcoming") {
      url.searchParams.set("lookahead", `${LOOKAHEAD_DAYS}`);
    }
    return [site, await this.#html(url)] as const;
  }

  async #html(url: URL): Promise<string> {
    try {
      const reply = await this.#pace.turn(() => {
        this.#onRequest?.();
        return this.#connections.withSession(this.#signedInAt, (site, jar) =>
          ask(site, jar, url),
        );
      });
      if (isForVisitors(reply.body) && !reply.next) {
        throw new Problem("sessionExpired");
      }
      // Never followed: the calendar answers at its own address.
      if (reply.next) throw new Problem("pageUnknown");
      return `${reply.body}`;
    } catch (error) {
      const { code } = error as Partial<Problem>;
      if (code === "signInAgain") throw new Problem("sessionCut");
      if (code !== "sessionExpired") throw error;
      // Or only this page leads elsewhere: the check of the session tells.
      await this.#pace.turn(() => {
        this.#onRequest?.();
        return this.#connections
          .confirmSession(this.#signedInAt)
          .catch((failure) => {
            const isCut = (failure as Partial<Problem>).code === "signInAgain";
            throw isCut ? new Problem("sessionCut") : failure;
          });
      });
      throw new Problem("pageUnknown");
    }
  }
}

function isUnreadable(error: unknown): boolean {
  return UNREADABLE.includes((error as Partial<Problem>).code ?? "");
}

/** Whether this page had a date that no page had before. */
function add(events: Map<number, PageEvent>, page: PageEvent[]): boolean {
  const before = events.size;
  for (const event of page) events.set(event.id, event);
  return events.size > before;
}

/** With the identifier that the calendar export of Moodle gives the date. */
function toEvent(
  { id, title, description, course, start, end }: PageEvent,
  host: string,
  hide: (text: string) => string,
): CalendarEvent {
  const instant = (seconds: number) => new Date(seconds * 1000).toISOString();
  return {
    uid: `${id}@${host}`,
    title: hide(decodeHtml(title)),
    description: hide(description),
    course: hide(course),
    start: instant(start),
    end: end !== null && end > start ? instant(end) : null,
  };
}
