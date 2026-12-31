import { Problem } from "./problem.ts";
import { type EventTime, isAllDay, TimeZone } from "./timezone.ts";

export interface CalendarEvent {
  uid: string;
  title: string;
  description: string;
  /** Short name of the course, empty when there is none. */
  course: string;
  start: EventTime;
  /** Null for a deadline. For whole days, the day after the last one. */
  end: EventTime | null;
}

export interface Calendar {
  events: CalendarEvent[];
  /** Entries left out because their date or identifier made no sense. */
  unreadable: number;
  /** Dates are missing, and nobody knows how many. */
  incomplete?: boolean;
}

interface Property {
  params: string;
  value: string;
}

const DAY_MS = 86_400_000;
// "s": a value pasted from a web page can hold other marks of a new line.
const LINE = /^([\w-]+)((?:;(?:"[^"]*"|[^":])*)?):(.*)$/s;
const DATE = /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)(Z?))?$/;
/** Moodle writes each date of a series apart and never sends these. */
const RECURRENCE = ["RRULE", "RDATE", "RECURRENCE-ID"];

/**
 * `zone` is used for the rare times written without any time zone. `hide`
 * takes out of the texts what must not be kept.
 */
export function parseCalendar(
  data: string | Uint8Array,
  zone: TimeZone,
  hide = (text: string) => text,
): Calendar {
  const text = readText(data);
  if (!/^BEGIN:VCALENDAR\r?\n/i.test(text)) throw new Problem("notCalendar");

  const events = new Map<string, CalendarEvent>();
  const open: string[] = [];
  let properties = new Map<string, Property>();
  let unreadable = 0;
  for (const line of text.split(/\r?\n/)) {
    const [, rawName = "", params = "", value = ""] = LINE.exec(line) ?? [];
    const name = rawName.toUpperCase();
    if (name === "BEGIN") {
      open.push(value.toUpperCase());
      if (open.at(-1) === "VEVENT") properties = new Map();
    } else if (name === "END") {
      const component = open.pop();
      if (component !== value.toUpperCase()) throw new Problem("truncated");
      if (component !== "VEVENT") continue;
      const event = toEvent(properties, zone, hide);
      if (event) events.set(event.uid, event);
      else unreadable += 1;
    } else if (open.at(-1) === "VEVENT") {
      properties.set(name, { params, value });
    }
  }
  if (open.length > 0) throw new Problem("truncated");
  return { events: [...events.values()], unreadable };
}

/**
 * A line that starts with a space or a tab continues the previous one. Lines
 * can be cut inside a character, so they are joined before reading the text.
 */
function readText(data: string | Uint8Array): string {
  const bytes = Buffer.from(data as Uint8Array);
  const joined = bytes.toString("latin1").replace(/\r?\n[ \t]/g, "");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.from(joined, "latin1"),
    );
  } catch {
    throw new Problem("notCalendar");
  }
}

function toEvent(
  properties: Map<string, Property>,
  zone: TimeZone,
  hide: (text: string) => string,
): CalendarEvent | null {
  const text = (name: string) =>
    unescapeText(properties.get(name)?.value ?? "");
  const uid = text("UID");
  const start = toTime(properties.get("DTSTART"), zone);
  if (!uid || !start || RECURRENCE.some((name) => properties.has(name))) {
    return null;
  }
  const end = toTime(properties.get("DTEND"), zone);
  return {
    uid,
    title: hide(decodeHtml(text("SUMMARY"))),
    description: hide(text("DESCRIPTION")),
    course: hide(decodeHtml(text("CATEGORIES"))),
    start,
    end: end && lasts(start, end) ? end : null,
  };
}

/** Moodle ends a deadline when it starts; a single whole day needs no end. */
function lasts(start: EventTime, end: EventTime): boolean {
  if (isAllDay(start) !== isAllDay(end)) return false;
  const length = Date.parse(end) - Date.parse(start);
  return length > (isAllDay(start) ? DAY_MS : 0);
}

function toTime(
  property: Property | undefined,
  defaultZone: TimeZone,
): EventTime | null {
  const [, year, month, day, hour, minute, second, utc] =
    DATE.exec(property?.value ?? "") ?? [];
  if (!property || !year) return null;
  const date = `${year}-${month}-${day}`;
  const wall = `${date}T${hour ?? "00"}:${minute ?? "00"}:${second ?? "00"}.000Z`;
  const local = Date.parse(wall);
  // Refuses 31 February, which Date.parse can turn into 3 March.
  if (Number.isNaN(local) || new Date(local).toISOString() !== wall) {
    return null;
  }
  if (!hour) return date;
  if (utc) return wall;
  const [, quoted, plain] =
    /;TZID=(?:"([^"]*)"|([^;]*))/i.exec(property.params) ?? [];
  const name = quoted ?? plain;
  try {
    const zone = name ? new TimeZone(name) : defaultZone;
    return new Date(zone.toInstant(local)).toISOString();
  } catch {
    return null;
  }
}

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  nbsp: "\u00a0",
};

/**
 * Moodle writes titles and names of courses for a web page: "&" comes as
 * "&amp;". Decoded once, as a browser does: what looks like code stays text.
 */
export function decodeHtml(text: string): string {
  return text.replace(
    /&(?:(amp|lt|gt|quot|nbsp)|#(\d{1,7})|#x([\da-f]{1,6}));/gi,
    (entity, name?: string, decimal?: string, hexadecimal?: string) => {
      if (name) return NAMED[name] ?? entity;
      const code = Number(decimal ?? `0x${hexadecimal}`);
      const character = code <= 0x10ffff ? String.fromCodePoint(code) : "";
      // Neither a control character nor half of one.
      return /^[^\p{Cc}\p{Cs}]$/u.test(character) ? character : entity;
    },
  );
}

function unescapeText(value: string): string {
  return value.replace(/\\([\\,;nN])/g, (_, character: string) =>
    character.toLowerCase() === "n" ? "\n" : character,
  );
}
