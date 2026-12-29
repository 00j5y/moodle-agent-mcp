const DAY_MS = 86_400_000;

/** Converts between instants and the local time of one IANA time zone. */
export class TimeZone {
  readonly name: string;
  readonly #format: Intl.DateTimeFormat;

  /** Throws a RangeError when the zone is unknown. */
  constructor(name: string) {
    this.#format = new Intl.DateTimeFormat("en-US", {
      timeZone: name,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    this.name = name;
  }

  #offsetAt(instant: number): number {
    const parts = new Map(
      this.#format
        .formatToParts(instant)
        .map(({ type, value }) => [type, Number(value)]),
    );
    const part = (name: Intl.DateTimeFormatPartTypes) => parts.get(name) ?? 0;
    const local = Date.UTC(
      part("year"),
      part("month") - 1,
      part("day"),
      part("hour"),
      part("minute"),
      part("second"),
    );
    return local - Math.floor(instant / 1000) * 1000;
  }

  /**
   * `local` is a wall-clock time written as if it were UTC. As in RFC 5545, a
   * time that happens twice is the first one, and a time skipped by a clock
   * change is read with the offset from before the change.
   */
  toInstant(local: number): number {
    const before = local - this.#offsetAt(local - DAY_MS);
    const after = local - this.#offsetAt(local + DAY_MS);
    const matches = (instant: number) =>
      instant + this.#offsetAt(instant) === local;
    return !matches(before) && matches(after) ? after : before;
  }

  /** Like 2027-03-26T23:59:00+01:00. */
  toIso(instant: number): string {
    const offset = this.#offsetAt(instant);
    const local = new Date(instant + offset).toISOString().slice(0, 19);
    const minutes = Math.abs(offset) / 60_000;
    const pad = (value: number) => String(Math.floor(value)).padStart(2, "0");
    return `${local}${offset < 0 ? "-" : "+"}${pad(minutes / 60)}:${pad(minutes % 60)}`;
  }
}

/** A day without a time (`2027-03-26`) or an instant (`2027-03-26T22:59:00.000Z`). */
export type EventTime = string;

export function isAllDay(time: EventTime): boolean {
  return !time.includes("T");
}

/** `day` is a whole day, like `2027-03-26`. */
export function addDays(day: EventTime, count: number): EventTime {
  const date = new Date(Date.parse(day) + count * DAY_MS);
  return date.toISOString().slice(0, 10);
}

/** When it starts: for a whole day, midnight in the user's time zone. */
export function instantOf(time: EventTime, zone: TimeZone): number {
  const instant = Date.parse(time);
  return isAllDay(time) ? zone.toInstant(instant) : instant;
}
