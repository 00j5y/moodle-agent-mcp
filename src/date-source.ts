import type { Calendar } from "./ical.ts";
import type { TimeZone } from "./timezone.ts";

/** Where the dates come from: the calendar link, or else the session. */
export interface DateSource {
  /** Tells calendars apart in the local data, without giving a secret away. */
  readonly id: string;
  /** The Moodle site of these dates. */
  readonly site: string;
  readonly isSession: boolean;
  readonly dropsFutureDates: boolean;
  /** How far ahead of a reading it looks. Null when unknown. */
  readonly lookaheadMs: number | null;
  /**
   * Reads all the dates. Throws only `Problem`s. A source that takes many
   * requests calls `onRequest` before each of them.
   */
  read(zone: TimeZone, onRequest?: () => void): Promise<Calendar>;
  /** Takes its secrets out of a text, in case Moodle repeats them. */
  hideIn(text: string): string;
  /** The page of Moodle that shows the dates of a day. */
  pageOf(startMs: number): string;
}
