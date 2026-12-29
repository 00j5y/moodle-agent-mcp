import { chmodSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as z from "zod";
import {
  CHANGE_KINDS,
  type Change,
  type Comparison,
  type KnownEvent,
} from "./changes.ts";
import type { Calendar } from "./ical.ts";
import { Problem, type ProblemCode } from "./problem.ts";

/** After a good reading, and after a failed one. */
export const READ_EVERY_MS = 15 * 60_000;
export const RETRY_AFTER_MS = 60_000;
/** Longer than a download can last: past this, its process has died. */
const ABANDONED_AFTER_MS = 30_000;
/** Computers adjust their clock by a little all the time: not a set back. */
const CLOCK_ADJUSTMENT_MS = 60_000;

const VERSION = 1;
// Reminders will read this file from another process. Instants are in
// milliseconds since 1970; see `EventTime` for the start and end of events.
const SCHEMA = `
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
  seen_at INTEGER NOT NULL,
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
PRAGMA user_version = ${VERSION};
`;

const time = z.string().refine((text) => !Number.isNaN(Date.parse(text)));
const savedEvent = z.object({
  uid: z.string(),
  title: z.string(),
  description: z.string(),
  course: z.string(),
  start: time,
  end: time.nullable(),
});
const savedChange = z.object({
  detectedAt: z.number(),
  kind: z.enum(CHANGE_KINDS),
  before: savedEvent.nullable(),
  after: savedEvent.nullable(),
});

const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

export interface CalendarState {
  attemptedAt: number;
  running: boolean;
  firstReadAt: number | null;
  readAt: number | null;
  unreadable: number;
  /** Why the last reading failed. Null when it went well. */
  problem: Problem | null;
}

export interface DetectedChange extends Change {
  detectedAt: number;
}

/**
 * What is known about the calendars, shared by every agent of this user.
 * SQLite keeps it whole when a write is cut or two processes meet.
 */
export class Store {
  readonly #db: DatabaseSync;
  readonly #path: string;

  private constructor(db: DatabaseSync, path: string) {
    this.#db = db;
    this.#path = path;
  }

  /** Runs `use` with the store, closes it, and explains what went wrong. */
  static async use<T>(
    path: string,
    use: (store: Store) => T | Promise<T>,
  ): Promise<T> {
    let db: DatabaseSync | undefined;
    try {
      db = openPrivately(path);
      keepPrivate(path);
      const store = new Store(db, path);
      store.#prepare();
      return await use(store);
    } catch (error) {
      throw storeProblem(error, path);
    } finally {
      db?.close();
    }
  }

  #prepare(): void {
    this.#db.exec("PRAGMA busy_timeout = 5000");
    if (this.#version() === VERSION) return;
    this.#atomically(() => {
      const version = this.#version();
      if (version > VERSION) throw new Problem("storeTooNew", this.#path);
      if (version === 0) this.#db.exec(SCHEMA);
    });
  }

  #version(): number {
    return Number(this.#db.prepare("PRAGMA user_version").get()?.user_version);
  }

  /** All or nothing, one process at a time. */
  #atomically<T>(run: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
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
      problem: row.problem
        ? new Problem(row.problem as ProblemCode, `${row.problem_detail ?? ""}`)
        : null,
    };
  }

  events(calendar: string): KnownEvent[] {
    return this.#db
      .prepare(
        `SELECT uid, title, description, course, start, "end",
          seen_at AS seenAt, missing_since AS missingSince FROM event WHERE calendar = ?`,
      )
      .all(calendar) as unknown as KnownEvent[];
  }

  /** Latest first. */
  changes(calendar: string, since: number): DetectedChange[] {
    return this.#db
      .prepare(
        `SELECT detected_at AS detectedAt, kind, before, after FROM change
          WHERE calendar = ? AND detected_at >= ? ORDER BY id DESC`,
      )
      .all(calendar, since)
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
   */
  claimReading(calendar: string, clock: () => number): number | null {
    return this.#atomically(() => {
      const now = clock();
      const state = this.state(calendar);
      if (state && !isReadingDue(state, now)) return null;
      this.#db
        .prepare(
          `INSERT INTO calendar (id, attempted_at, running) VALUES (?, ?, 1)
            ON CONFLICT (id) DO UPDATE
            SET attempted_at = excluded.attempted_at, running = 1`,
        )
        .run(calendar, now);
      return now;
    });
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

  saveReading(
    calendar: string,
    claimedAt: number,
    { events, unreadable }: Calendar,
    compareWith: (
      known: Map<string, KnownEvent>,
      previous: CalendarState,
    ) => Comparison,
  ): void {
    this.#atomically(() => {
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
            first_read_at = coalesce(first_read_at, attempted_at) WHERE id = ?`,
        )
        .run(unreadable, calendar);
      const saveEvent = this.#db.prepare(
        `INSERT OR REPLACE INTO event
          (calendar, uid, title, description, course, start, "end", seen_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const event of events) {
        const { uid, title, description, course, start, end } = event;
        saveEvent.run(
          calendar,
          uid,
          title,
          description,
          course,
          start,
          end,
          claimedAt,
        );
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
          JSON.stringify(before),
          JSON.stringify(after),
        );
      }
    });
  }
}

function isReadingDue(state: CalendarState, now: number): boolean {
  const age = now - state.attemptedAt;
  if (age < -CLOCK_ADJUSTMENT_MS) return true; // The clock was set back.
  if (state.running) return age >= ABANDONED_AFTER_MS;
  return age >= (state.problem ? RETRY_AFTER_MS : READ_EVERY_MS);
}

/** Creates what is missing, for this user only where the system has a say. */
function openPrivately(path: string): DatabaseSync {
  const umask = process.umask(0o077);
  try {
    mkdirSync(dirname(path), { recursive: true });
    return new DatabaseSync(path);
  } finally {
    process.umask(umask);
  }
}

/** What SQLite can put next to its file. The file itself comes first. */
const SQLITE_FILES = ["", "-journal", "-wal", "-shm"];

/**
 * Takes away the access other users have to a file that was already there, a
 * restored copy for example. SQLite writes nothing before its first command.
 */
function keepPrivate(path: string): void {
  // Windows has no such modes: the user's folder protects the file.
  if (process.platform === "win32") return;
  const realPath = realpathSync(path);
  for (const suffix of SQLITE_FILES) {
    const file = realPath + suffix;
    if (isPrivate(file)) continue;
    try {
      chmodSync(file, 0o600);
    } catch {
      // Checked below: some disks refuse, others change nothing in silence.
    }
    if (!isPrivate(file)) throw new Problem("storeNotPrivate", file);
  }
}

/** True for a file that does not exist. */
function isPrivate(file: string): boolean {
  const { mode = 0 } = statSync(file, { throwIfNoEntry: false }) ?? {};
  return (mode & 0o077) === 0;
}

function storeProblem(error: unknown, path: string): unknown {
  if (!(error instanceof Error) || error instanceof Problem) return error;
  const { code, errcode, syscall } = error as {
    code?: string;
    errcode?: number;
    syscall?: string;
  };
  if (code === "ERR_SQLITE_ERROR") {
    const damaged = [SQLITE_CORRUPT, SQLITE_NOTADB].includes(
      (errcode ?? 0) & 0xff,
    );
    return new Problem(damaged ? "storeUnreadable" : "storeUnavailable", path);
  }
  return syscall ? new Problem("storeUnavailable", path) : error;
}
