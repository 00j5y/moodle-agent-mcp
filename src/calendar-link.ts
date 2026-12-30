import { createHash } from "node:crypto";
import { withoutSecret } from "./cleaning.ts";
import { get, isSafe } from "./http.ts";
import { Problem } from "./problem.ts";
import { MoodleSite } from "./site.ts";

const DAY_MS = 86_400_000;

/**
 * Moodle's calendar export link. It opens the user's calendar to anyone who
 * has it, so it stays in this object: nothing else can read or print it.
 */
export class CalendarLink {
  readonly #url: URL;
  /** Tells calendars apart in the local data, without giving the link away. */
  readonly id: string;
  /** "Next week" and "next month" exports drop dates that are still to come. */
  readonly dropsFutureDates: boolean;
  /**
   * How far ahead of a reading the export goes. Null when the link does not
   * say: whole weeks or months, or a period chosen by the site.
   */
  readonly lookaheadMs: number | null;

  constructor(link: string) {
    const url = URL.parse(link.trim());
    if (!url || url.username || url.password) throw new Problem("badLink");
    if (!isSafe(url)) throw new Problem("insecureLink");
    url.hash = "";
    this.#url = url;

    // A new key for the same calendar must not look like a new calendar.
    const withoutKey = new URL(url);
    withoutKey.searchParams.delete("authtoken");
    withoutKey.searchParams.sort();
    this.id = createHash("sha256").update(withoutKey.href).digest("hex");
    const period = url.searchParams.get("preset_time") ?? "";
    this.dropsFutureDates = /^(week|month)next$/.test(period);
    this.lookaheadMs = period === "recentupcoming" ? 60 * DAY_MS : null;
  }

  /** Reads the calendar with a single GET. Throws only `Problem`s. */
  async download(timeoutMs?: number): Promise<Buffer> {
    const { status, location, body } = await get(this.#url, { timeoutMs });
    // A redirect could take the key to another site: never followed.
    if (location !== null) throw new Problem("redirected");
    if (status !== 200) throw new Problem("httpStatus", `${status}`);
    // Moodle answers 200 even when it refuses the key.
    if (body.toString().trim() === "Invalid authentication") {
      throw new Problem("linkRefused");
    }
    return body;
  }

  /** Takes the key of this link out of a text, in case Moodle repeats it. */
  hideIn(text: string): string {
    const key = this.#url.searchParams.get("authtoken");
    return key ? withoutSecret(text, key) : text;
  }

  /**
   * The page of Moodle that shows a date with its whole description. It holds
   * nothing of the key: the user has to be signed in there.
   */
  pageOf(uid: string, startMs: number): string {
    const seconds = Math.floor(startMs / 1000);
    const page = `/calendar/view.php?view=day&time=${seconds}`;
    const url = new MoodleSite(this.site).page(page);
    const [, event] = /^(\d{1,15})@/.exec(uid) ?? [];
    if (event) url.hash = `event_${event}`;
    return url.href;
  }

  /** The Moodle site this calendar comes from. */
  get site(): string {
    return this.#url.origin + this.#url.pathname;
  }
}
