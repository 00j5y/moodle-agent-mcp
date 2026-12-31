import type { DateSource } from "./date-source.ts";
import type { Calendar, CalendarEvent } from "./ical.ts";
import { instantOf, type TimeZone } from "./timezone.ts";

export interface KnownEvent extends CalendarEvent {
  /** How agents name it. */
  id: string;
  /** The last good reading did not have it. */
  isAbsent: boolean;
  /** When it stopped being in the calendar. Null while it is there. */
  missingSince: number | null;
}

export const CHANGE_KINDS = [
  /** New: the previous reading would have shown it. */
  "added",
  /** Too far ahead for the previous reading: it may be new, or old. */
  "entered",
  /** Seen for the first time, without knowing which of the two it is. */
  "appeared",
  "moved",
  "renamed",
  /** Not "cancelled": Moodle does not say why a date went away. */
  "missing",
  "returned",
] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export interface Change {
  kind: ChangeKind;
  before: CalendarEvent | null;
  after: CalendarEvent | null;
}

/** Moodle's clock can differ by this much, so the exported period as well. */
const DRIFT_MS = 10 * 60_000;

export interface Comparison {
  changes: Change[];
  /** Identifiers of the future dates that just left the calendar. */
  missing: string[];
}

export interface Context {
  now: number;
  zone: TimeZone;
  link: Pick<DateSource, "dropsFutureDates" | "lookaheadMs">;
  /** The last good reading, however old. */
  previous: { readAt: number | null; unreadable: number };
}

export function compare(
  known: Map<string, KnownEvent>,
  calendar: Calendar,
  context: Context,
): Comparison {
  const { dropsFutureDates } = context.link;
  const changes: Change[] = [];
  const missing: string[] = [];

  for (const after of calendar.events) {
    const before = known.get(after.uid);
    if (!before) {
      changes.push({ kind: firstSight(after, context), before: null, after });
      continue;
    }
    const moved = before.start !== after.start || before.end !== after.end;
    const renamed = before.title !== after.title;
    if (moved) changes.push({ kind: "moved", before, after });
    if (renamed) changes.push({ kind: "renamed", before, after });
    if (before.missingSince !== null && !moved && !dropsFutureDates) {
      changes.push({ kind: "returned", before, after });
    }
  }

  // An entry we could not read may be the very one that seems to be missing.
  if (calendar.unreadable > 0 || calendar.incomplete) {
    return { changes, missing };
  }

  const present = new Set(calendar.events.map(({ uid }) => uid));
  for (const event of known.values()) {
    if (present.has(event.uid) || event.missingSince !== null) continue;
    // Past dates leave the export by themselves: that means nothing.
    if (instantOf(event.start, context.zone) <= context.now + DRIFT_MS) {
      continue;
    }
    missing.push(event.uid);
    if (!dropsFutureDates) {
      changes.push({ kind: "missing", before: event, after: null });
    }
  }
  return { changes, missing };
}

/** Why a date is there now and was not in the previous reading. */
function firstSight(event: CalendarEvent, context: Context): ChangeKind {
  const { now, zone, link, previous } = context;
  // In the future: the computer's clock was wrong then, or is wrong now.
  if (link.lookaheadMs === null || !previous.readAt || previous.readAt > now) {
    return "appeared";
  }
  const beyond =
    instantOf(event.start, zone) - (previous.readAt + link.lookaheadMs);
  if (beyond > DRIFT_MS) return "entered";
  // It could also be one of the entries that could not be read.
  return beyond < -DRIFT_MS && previous.unreadable === 0 ? "added" : "appeared";
}
