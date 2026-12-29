import type { Calendar, CalendarEvent } from "./ical.ts";
import { instantOf, type TimeZone } from "./timezone.ts";

export interface KnownEvent extends CalendarEvent {
  /** When it stopped being in the calendar. Null while it is there. */
  missingSince: number | null;
}

/** `missing` is not "cancelled": Moodle does not say why a date went away. */
export type ChangeKind = "added" | "moved" | "renamed" | "missing" | "returned";

export interface Change {
  kind: ChangeKind;
  before: CalendarEvent | null;
  after: CalendarEvent | null;
}

/** Around its start, a date can leave the export because of clock drift. */
const DRIFT_MS = 10 * 60_000;

export interface Comparison {
  changes: Change[];
  /** Identifiers of the future dates that just left the calendar. */
  missing: string[];
}

export function compare(
  known: Map<string, KnownEvent>,
  calendar: Calendar,
  context: { now: number; zone: TimeZone; dropsFutureDates: boolean },
): Comparison {
  const changes: Change[] = [];
  const missing: string[] = [];

  for (const after of calendar.events) {
    const before = known.get(after.uid);
    if (!before) {
      changes.push({ kind: "added", before: null, after });
      continue;
    }
    const moved = before.start !== after.start || before.end !== after.end;
    const renamed = before.title !== after.title;
    if (moved) changes.push({ kind: "moved", before, after });
    if (renamed) changes.push({ kind: "renamed", before, after });
    if (before.missingSince !== null && !moved && !context.dropsFutureDates) {
      changes.push({ kind: "returned", before, after });
    }
  }

  // An entry we could not read may be the very one that seems to be missing.
  if (calendar.unreadable > 0) return { changes, missing };

  const present = new Set(calendar.events.map(({ uid }) => uid));
  for (const event of known.values()) {
    if (present.has(event.uid) || event.missingSince !== null) continue;
    // Past dates leave the export by themselves: that means nothing.
    if (instantOf(event.start, context.zone) <= context.now + DRIFT_MS) {
      continue;
    }
    missing.push(event.uid);
    if (!context.dropsFutureDates) {
      changes.push({ kind: "missing", before: event, after: null });
    }
  }
  return { changes, missing };
}
