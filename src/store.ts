import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import * as z from "zod";
import {
  CHANGE_KINDS,
  type Change,
  type Comparison,
  type KnownEvent,
} from "./changes.ts";
import {
  Deliveries,
  PAUSE_TABLE,
  REFUSED_TABLE,
  REMINDER_TABLES,
} from "./deliveries.ts";
import { type Calendar, type CalendarEvent, decodeHtml } from "./ical.ts";
import {
  atomically,
  fileProblem,
  isBeyondUse,
  openDatabase,
  removeDatabase,
} from "./private-file.ts";
import { Problem, type ProblemCode } from "./problem.ts";
import { isDue, REQUEST_EVERY_MS, wasSetBack } from "./spacing.ts";

/** Longer than one request can last: silent past this, its process has died. */
const ABANDONED_AFTER_MS = 30_000;

// The reminder engine uses this file from another process. Instants are in
// milliseconds since 1970; see `EventTime` for the start and end of events.
const TABLES = `
CREATE TABLE calendar (
  id TEXT PRIMARY KEY,
  attempted_at INTEGER NOT NULL,
  running INTEGER NOT NULL,
  first_read_at INTEGER,
  read_at INTEGER,
  unreadable INTEGER NOT NULL DEFAULT 0,
  problem TEXT,
  problem_detail TEXT
) STRICT;
CREATE TABLE event (
  calendar TEXT NOT NULL REFERENCES calendar (id),
  uid TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  course TEXT NOT NULL,
  start TEXT NOT NULL,
  "end" TEXT,
  absent INTEGER NOT NULL DEFAULT 0,
  missing_since INTEGER,
  PRIMARY KEY (calendar, uid)
) STRICT;
CREATE TABLE change (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  calendar TEXT NOT NULL REFERENCES calendar (id),
  detected_at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  before TEXT,
  after TEXT
) STRICT;
`;
/** The time of the last reading was in each event: all were rewritten. */
const ABSENT_INSTEAD_OF_SEEN = `
ALTER TABLE event ADD COLUMN absent INTEGER NOT NULL DEFAULT 0;
UPDATE event SET absent = 1
  WHERE seen_at IS NOT (SELECT read_at FROM calendar WHERE id = calendar);
ALTER TABLE event DROP COLUMN seen_at;
`;
/** A reading of many pages takes its time, and spaces the next one. */
const LONG_READINGS = `
ALTER TABLE calendar ADD COLUMN requests INTEGER NOT NULL DEFAULT 0;
ALTER TABLE calendar ADD COLUMN alive_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE calendar ADD COLUMN incomplete INTEGER NOT NULL DEFAULT 0;
UPDATE calendar SET alive_at = attempted_at;
`;
const SCHEMA = {
  version: 6,
  tables:
    TABLES + LONG_READINGS + REMINDER_TABLES + PAUSE_TABLE + REFUSED_TABLE,
  upgrade: (db: DatabaseSync, from: number) => {
    if (from < 2) decodeTitles(db);
    if (from < 3) {
      db.exec(ABSENT_INSTEAD_OF_SEEN);
      db.exec(REMINDER_TABLES);
    }
    if (from < 4) db.exec(PAUSE_TABLE);
    if (from < 5) db.exec(REFUSED_TABLE);
    db.exec(LONG_READINGS);
  },
  waitMs: 5000,
};

/**
 * Version 1 kept titles and courses as Moodle writes them, "&amp;" included.
 * Without this, the next reading would call them renamed.
 */
function decodeTitles(db: DatabaseSync): void {
  db.function("decode_html", { deterministic: true }, (text) =>
    decodeHtml(`${text}`),
  );
  db.exec(
    "UPDATE event SET title = decode_html(title), course = decode_html(course)",
  );
  for (const side of ["before", "after"]) {
    // What is damaged stays so: reading it says it.
    db.exec(
      `UPDATE change SET ${side} = json_set(${side},
        '$.title', decode_html(${side} ->> '$.title'),
        '$.course', decode_html(${side} ->> '$.course'))
        WHERE json_valid(${side}) AND json_type(${side}) = 'object'`,
    );
  }
}

const time = z.string().refine((text) => !Number.isNaN(Date.parse(text)));
const savedEvent = z.object({
  uid: z.string(),
  title: z.string(),
  description: z.string(),
  course: z.string(),
  start: time,
  end: time.nullable(),
});
/** Descriptions are long, and only the current one is of any use. */
const changedEvent = savedEvent.extend({
  description: z.string().default(""),
});
const savedChange = z.object({
  id: z.number(),
  detectedAt: z.number(),
  kind: z.enum(CHANGE_KINDS),
  before: changedEvent.nullable(),
  after: changedEvent.nullable(),
});

export interface CalendarState {
  attemptedAt: number;
  running: boolean;
  firstReadAt: number | null;
  readAt: number | null;
  unreadable: number;
  /** There were too many dates to read them all. */
  incomplete: boolean;
  /** Pages the last reading asked for. None for a calendar link. */
  requests: number;
  /** When the last reading last showed it was still going on. */
  aliveAt: number;
  /** Why the last reading failed. Null when it went well. */
  problem: Problem | null;
}

export interface DetectedChange extends Change {
  /** Grows with each change. */
  id: number;
  detectedAt: number;
}

/** What is known about the calendars, shared by every agent of this user. */
export class Store {
  readonly #db: DatabaseSync;
  readonly #path: string;
  readonly deliveries: Deliveries;

  private constructor(db: DatabaseSync, path: string) {
    this.#db = db;
    this.#path = path;
    this.deliveries = new Deliveries(db);
  }

  /**
   * Runs `use` with the store, closes it, and explains what went wrong. This
   * process does nothing else while it waits for the file.
   */
  static async use<T>(
    path: string,
    use: (store: Store) => T | Promise<T>,
    waitMs = SCHEMA.waitMs,
  ): Promise<T> {
    let db: DatabaseSync | undefined;
    try {
      db = openDatabase(path, { ...SCHEMA, waitMs });
      return await use(new Store(db, path));
    } catch (error) {
      throw fileProblem(error, path);
    } finally {
      db?.close();
    }
  }

  /** Forgets calendars and reminders, even if the file is damaged. */
  static async erase(path: string): Promise<void> {
    if (!existsSync(path)) return;
    try {
      await Store.use(path, (store) =>
        atomically(store.#db, () => {
          store.deliveries.erase();
          store.#db.exec(
            "DELETE FROM change; DELETE FROM event; DELETE FROM calendar",
          );
        }),
      );
    } catch (error) {
      if (!isBeyondUse(error)) throw error;
      removeDatabase(path);
    }
  }

  state(calendar: string): CalendarState | null {
    const row = this.#db
      .prepare("SELECT * FROM calendar WHERE id = ?")
      .get(calendar);
    if (!row) return null;
    return {
      attemptedAt: Number(row.attempted_at),
      running: row.running === 1,
      firstReadAt: row.first_read_at as number | null,
      readAt: row.read_at as number | null,
      unreadable: Number(row.unreadable),
      incomplete: row.incomplete === 1,
      requests: Number(row.requests),
      aliveAt: Number(row.alive_at),
      problem: row.problem
        ? new Problem(row.problem as ProblemCode, `${row.problem_detail ?? ""}`)
        : null,
    };
  }

  events(calendar: string): KnownEvent[] {
    const rows = this.#db
      .prepare(
        `SELECT uid, title, description, course, start, "end", absent,
          missing_since AS missingSince FROM event WHERE calendar = ?`,
      )
      .all(calendar) as unknown as (CalendarEvent &
      Pick<KnownEvent, "missingSince"> & { absent: number })[];
    return rows.map(({ absent, ...event }) => ({
      ...event,
      id: shortId(calendar, event.uid),
      isAbsent: absent === 1,
    }));
  }

  /** Latest first: those detected since then, or after the one with this id. */
  changes(calendar: string, since: number, afterId = 0): DetectedChange[] {
    return this.#db
      .prepare(
        `SELECT id, detected_at AS detectedAt, kind, before, after FROM change
          WHERE calendar = ? AND detected_at >= ? AND id > ? ORDER BY id DESC`,
      )
      .all(calendar, since, afterId)
      .map((row) => {
        try {
          const before = JSON.parse(`${row.before}`);
          const after = JSON.parse(`${row.after}`);
          return savedChange.parse({ ...row, before, after });
        } catch {
          throw new Problem("storeUnreadable", this.#path);
        }
      });
  }

  /**
   * Books the next reading, for one process only, and says when. Null when the
   * last one is recent enough or still going on. The clock is read once the
   * file is ours: another process may have read the calendar while we waited.
   * A calendar that is not there is only created if `mayCreate`: what the user
   * has just erased must not come back.
   */
  claimReading(
    calendar: string,
    clock: () => number,
    mayCreate = true,
  ): number | null {
    // Most of the time, there is nothing to book and nobody to wait for.
    const known = this.state(calendar);
    if (known && !isReadingDue(known, clock())) return null;
    return atomically(this.#db, () => {
      const now = clock();
      const state = this.state(calendar);
      if (state ? !isReadingDue(state, now) : !mayCreate) return null;
      this.#db
        .prepare(
          `INSERT INTO calendar (id, attempted_at, running, alive_at)
            VALUES (?, ?, 1, ?) ON CONFLICT (id) DO UPDATE
            SET attempted_at = excluded.attempted_at, running = 1,
              alive_at = excluded.alive_at`,
        )
        .run(calendar, now, now);
      return now;
    });
  }

  /** The reading booked at `claimedAt` is asking for one more page. */
  keepReading(
    calendar: string,
    claimedAt: number,
    requests: number,
    now: number,
  ): void {
    this.#db
      .prepare(
        `UPDATE calendar SET requests = ?, alive_at = ?
          WHERE id = ? AND attempted_at = ? AND running = 1`,
      )
      .run(requests, now, calendar, claimedAt);
  }

  /** Undoes `claimReading`, as if nobody had asked. */
  giveUpReading(calendar: string, claimedAt: number): void {
    const claimed = "id = ? AND attempted_at = ? AND running = 1";
    atomically(this.#db, () => {
      this.#db
        .prepare(`DELETE FROM calendar WHERE ${claimed} AND read_at IS NULL`)
        .run(calendar, claimedAt);
      this.#db
        .prepare(`UPDATE calendar SET running = 0 WHERE ${claimed}`)
        .run(calendar, claimedAt);
    });
  }

  /** The link was changed: what went wrong with the last one is over. */
  forgetFailure(calendar: string): void {
    this.#db
      .prepare(
        `UPDATE calendar SET attempted_at = 0, problem = NULL,
          problem_detail = NULL
          WHERE id = ? AND running = 0 AND problem IS NOT NULL`,
      )
      .run(calendar);
  }

  /** `claimedAt` is the time given by `claimReading`. */
  saveFailure(calendar: string, claimedAt: number, problem: Problem): void {
    this.#db
      .prepare(
        `UPDATE calendar SET running = 0, problem = ?, problem_detail = ?
          WHERE id = ? AND attempted_at = ? AND running = 1`,
      )
      .run(problem.code, problem.detail, calendar, claimedAt);
  }

  /** Only writes what changed: writing keeps the other processes waiting. */
  saveReading(
    calendar: string,
    claimedAt: number,
    { events, unreadable, incomplete = false }: Calendar,
    compareWith: (
      known: Map<string, KnownEvent>,
      previous: CalendarState,
    ) => Comparison,
  ): void {
    atomically(this.#db, () => {
      const state = this.state(calendar);
      // A process that slept through its turn holds an outdated calendar.
      if (!state?.running || state.attemptedAt !== claimedAt) return;

      const known = this.events(calendar);
      const { changes, missing } = compareWith(
        new Map(known.map((event) => [event.uid, event])),
        state,
      );
      this.#db
        .prepare(
          `UPDATE calendar SET running = 0, problem = NULL,
            problem_detail = NULL, read_at = attempted_at, unreadable = ?,
            incomplete = ?,
            first_read_at = coalesce(first_read_at, attempted_at) WHERE id = ?`,
        )
        .run(unreadable, Number(incomplete), calendar);
      const saveEvent = this.#db.prepare(
        `INSERT INTO event
          (calendar, uid, title, description, course, start, "end")
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (calendar, uid) DO UPDATE SET title = excluded.title,
            description = excluded.description, course = excluded.course,
            start = excluded.start, "end" = excluded."end",
            absent = 0, missing_since = NULL
          WHERE (title, description, course, start, "end", absent, missing_since)
            IS NOT (excluded.title, excluded.description, excluded.course,
              excluded.start, excluded."end", 0, NULL)`,
      );
      for (const event of events) {
        const { uid, title, description, course, start, end } = event;
        saveEvent.run(calendar, uid, title, description, course, start, end);
      }
      const present = new Set(events.map(({ uid }) => uid));
      const markAbsent = this.#db.prepare(
        "UPDATE event SET absent = 1 WHERE calendar = ? AND uid = ?",
      );
      for (const { uid, isAbsent } of known) {
        if (!isAbsent && !present.has(uid)) markAbsent.run(calendar, uid);
      }
      const markMissing = this.#db.prepare(
        "UPDATE event SET missing_since = ? WHERE calendar = ? AND uid = ?",
      );
      for (const uid of missing) markMissing.run(claimedAt, calendar, uid);

      // The first reading is the reference: nothing in it is news.
      if (state.firstReadAt === null) return;
      const saveChange = this.#db.prepare(
        `INSERT INTO change (calendar, detected_at, kind, before, after)
          VALUES (?, ?, ?, ?, ?)`,
      );
      for (const { kind, before, after } of changes) {
        saveChange.run(
          calendar,
          claimedAt,
          kind,
          JSON.stringify(withoutDescription(before)),
          JSON.stringify(withoutDescription(after)),
        );
      }
    });
  }
}

function withoutDescription(event: CalendarEvent | null): object | null {
  return event && { ...event, description: undefined };
}

/** Moodle's own identifiers are long, and hold the address of the site. */
function shortId(calendar: string, uid: string): string {
  const hash = createHash("sha256").update(`${calendar} ${uid}`);
  return hash.digest("hex").slice(0, 12);
}

/** Whether the process doing the reading has shown life lately. */
export function isGoingOn(state: CalendarState, now: number): boolean {
  const { running, aliveAt } = state;
  return (
    running && !wasSetBack(aliveAt, now) && now - aliveAt < ABANDONED_AFTER_MS
  );
}

function isReadingDue(state: CalendarState, now: number): boolean {
  const { attemptedAt, aliveAt, requests } = state;
  if (wasSetBack(attemptedAt, now)) return true;
  // However it ended, what it asked of Moodle is waited for.
  if (now - attemptedAt < requests * REQUEST_EVERY_MS) return false;
  if (state.running) return now - aliveAt >= ABANDONED_AFTER_MS;
  return isDue(attemptedAt, state.problem !== null, now);
}
