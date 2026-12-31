import { createHash } from "node:crypto";
import type { Connections } from "./connections.ts";
import type { PageEvent } from "./course-page.ts";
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
/** Far more than a year of dates needs. */
const MAX_PAGES = 100;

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

  async read(): Promise<Calendar> {
    const hide = await this.#connections.secretHider();
    const events = new Map<number, PageEvent>();
    let unreadable = 0;
    let time = Math.floor(Date.now() / 1000);
    const limit = time + LOOKAHEAD_DAYS * DAY_S;
    for (let pages = 0; time <= limit; pages += 1) {
      // Better no reading than one that silently lacks dates.
      if (pages >= MAX_PAGES) throw new Problem("tooBig");
      const page = await this.#page("upcoming", time);
      unreadable = Math.max(unreadable, page.unreadable);
      const starts = page.events.map(({ start }) => start);
      if (starts.length === 0) break;
      const last = Math.max(time, ...starts);
      if (add(events, page.events)) {
        time = last;
        continue;
      }
      // Moodle shows few dates at once, from a whole hour: when one hour has
      // more than that, only the page of its day shows them all.
      if (page.events.length >= 5) {
        add(events, (await this.#page("day", last)).events);
      }
      time = last - (last % 3600) + 3600;
    }
    const host = this.site.replace(/^\w+:\/\//, "");
    return {
      events: [...events.values()]
        .filter(({ start }) => start <= limit)
        .map((event) => toEvent(event, host, hide)),
      unreadable,
    };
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
    const site = new MoodleSite(this.site);
    const url = site.page("/calendar/view.php");
    url.searchParams.set("view", view);
    url.searchParams.set("time", `${time}`);
    if (view === "upcoming") {
      url.searchParams.set("lookahead", `${LOOKAHEAD_DAYS}`);
    }
    return readMoodle("calendar", site, await this.#html(url));
  }

  async #html(url: URL): Promise<string> {
    try {
      const reply = await this.#pace.turn(() =>
        this.#connections.withSession(this.#signedInAt, (site, jar) =>
          ask(site, jar, url),
        ),
      );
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
      await this.#pace.turn(() =>
        this.#connections.confirmSession(this.#signedInAt).catch((failure) => {
          const isCut = (failure as Partial<Problem>).code === "signInAgain";
          throw isCut ? new Problem("sessionCut") : failure;
        }),
      );
      throw new Problem("pageUnknown");
    }
  }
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
