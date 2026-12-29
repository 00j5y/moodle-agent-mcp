import type { ChangeKind, KnownEvent } from "./changes.ts";
import type { CalendarEvent } from "./ical.ts";
import type { QuietHours } from "./reminder-settings.ts";
import type { DetectedChange } from "./store.ts";
import {
  addDays,
  type EventTime,
  instantOf,
  type TimeZone,
} from "./timezone.ts";

/** The last thing a destination was told about a deadline. */
export interface Told {
  start: EventTime;
  /** The shortest delay already used for this date. Null when none was. */
  delay: number | null;
  /** The last change taken into account. */
  change: number;
}

/** One thing to tell about one deadline. */
export interface Notice {
  /** "due" when the date only gets closer. */
  kind: "due" | Extract<ChangeKind, AlertKind>;
  event: KnownEvent;
  /** With the date it had, when it moved. */
  before: CalendarEvent | null;
  /** Since when there is something to tell. */
  since: number;
  /** What to remember once it has been told. */
  told: Told;
}

/**
 * The changes worth an alert. A date that only entered the exported period
 * proves nothing: it will be told when it gets close, like the others.
 */
const ALERT_KINDS = [
  "added",
  "appeared",
  "moved",
  "missing",
  "returned",
] as const;
type AlertKind = (typeof ALERT_KINDS)[number];

export interface Knowledge {
  events: KnownEvent[];
  /** Latest first. */
  changes: DetectedChange[];
  /** By identifier of event. */
  told: Map<string, Told>;
  /** Changes up to this one are no news for this destination. */
  sinceChange: number;
  done: Set<string>;
}

export interface Rules {
  now: number;
  zone: TimeZone;
  /** In milliseconds. */
  delays: number[];
  alerts: boolean;
  /** When the current quiet hours end. Null outside of them. */
  quietUntil: number | null;
  /** The export drops dates that are still to come: absent is not removed. */
  dropsFutureDates: boolean;
}

/**
 * What to tell now, soonest deadline first. Nothing is planned ahead: a date
 * that moves or goes away takes its reminders with it. After a long sleep,
 * only the closest reminder of each deadline is left.
 */
export function noticesDue(knowledge: Knowledge, rules: Rules): Notice[] {
  const { now, zone, quietUntil } = rules;
  const historyOf = (uid: string) =>
    knowledge.changes
      .filter(({ after, before }) => (after ?? before)?.uid === uid)
      .reverse();
  const startOf = ({ event }: Notice) => instantOf(event.start, zone);
  return knowledge.events
    .filter(({ uid }) => !knowledge.done.has(uid))
    .map((event) => noticeFor(event, historyOf(event.uid), knowledge, rules))
    .filter((notice) => notice !== null)
    .filter(
      (notice) =>
        startOf(notice) > now &&
        // Quiet hours delay, they never lose a deadline that ends with them.
        (quietUntil === null ||
          (notice.kind !== "missing" && startOf(notice) <= quietUntil)),
    )
    .sort((a, b) => startOf(a) - startOf(b));
}

function noticeFor(
  event: KnownEvent,
  history: DetectedChange[],
  { told, sinceChange }: Knowledge,
  { now, zone, delays, alerts, dropsFutureDates }: Rules,
): Notice | null {
  const last = told.get(event.uid);
  const seenChange = Math.max(sinceChange, last?.change ?? 0);
  const news = history.filter(({ id }) => id > seenChange);
  const latest = news.at(-1);
  const isThere = event.missingSince === null || dropsFutureDates;

  const alert = alerts ? alertFor(event, news, isThere) : null;
  const used = last?.start === event.start ? last.delay : null;
  const start = instantOf(event.start, zone);
  const delay = Math.min(...delays.filter((delay) => start - delay <= now));
  const isDue = isThere && delay < (used ?? Infinity);
  if (!alert && !isDue) return null;
  return {
    kind: "due",
    before: null,
    ...alert,
    event,
    since: Math.max(isDue ? start - delay : 0, latest?.detectedAt ?? 0),
    told: {
      start: event.start,
      // An alert also gives the date: it stands for the reminder due by now.
      delay: isDue ? delay : used,
      change: latest?.id ?? seenChange,
    },
  };
}

/** All that happened since the last time, as one alert or none. */
function alertFor(
  event: CalendarEvent,
  news: DetectedChange[],
  isThere: boolean,
): Pick<Notice, "kind" | "before"> | null {
  const first = news.find(({ kind }) => isAlert(kind));
  if (!first || !isAlert(first.kind)) return null;
  const { kind, before } = first;
  // Came and went, or went and came: the user has seen nothing of it.
  if (!isThere) {
    return before && kind !== "returned"
      ? { kind: "missing", before: null }
      : null;
  }
  if (!before) return { kind, before: null };
  if (before.start !== event.start || before.end !== event.end) {
    return { kind: "moved", before };
  }
  return kind === "returned" ? { kind, before: null } : null;
}

function isAlert(kind: ChangeKind): kind is AlertKind {
  return (ALERT_KINDS as readonly ChangeKind[]).includes(kind);
}

/** When the quiet hours going on now will end. Null outside of them. */
export function quietUntil(
  quiet: QuietHours | null,
  zone: TimeZone,
  now: number,
): number | null {
  if (!quiet) return null;
  const { from, to } = quiet;
  const local = zone.toIso(now);
  const day = local.slice(0, 10);
  const time = local.slice(11, 16);
  const isOvernight = from > to;
  const isQuiet = isOvernight
    ? time >= from || time < to
    : time >= from && time < to;
  if (!isQuiet) return null;
  const lastDay = isOvernight && time >= from ? addDays(day, 1) : day;
  return zone.toInstant(Date.parse(`${lastDay}T${to}:00Z`));
}
