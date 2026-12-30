import type { DatabaseSync } from "node:sqlite";
import { atomically } from "./private-file.ts";
import { Problem, type ProblemCode } from "./problem.ts";
import type { Notice, Told } from "./reminders.ts";
import { wasSetBack } from "./spacing.ts";

/** Longer than sending can last: past this, its process has died. */
const ABANDONED_AFTER_MS = 2 * 60_000;
/** How long to wait after each failure. After the last, no more tries. */
export const RETRY_AFTER_MS = [1, 5, 15, 60, 240].map((min) => min * 60_000);

// `since_change`: changes up to this one are no news for this destination.
// `claimed_at`: a process is sending a message there since then.
export const REMINDER_TABLES = `
CREATE TABLE destination (
  name TEXT PRIMARY KEY,
  since_change INTEGER NOT NULL,
  checked_at INTEGER,
  claimed_at INTEGER,
  sent_at INTEGER,
  failures INTEGER NOT NULL DEFAULT 0,
  failed_at INTEGER,
  problem TEXT,
  problem_detail TEXT
) STRICT;
CREATE TABLE told (
  destination TEXT NOT NULL,
  calendar TEXT NOT NULL,
  uid TEXT NOT NULL,
  start TEXT NOT NULL,
  delay INTEGER,
  change INTEGER NOT NULL,
  PRIMARY KEY (destination, calendar, uid)
) STRICT;
CREATE TABLE done (
  calendar TEXT NOT NULL,
  uid TEXT NOT NULL,
  PRIMARY KEY (calendar, uid)
) STRICT;
`;

export interface DestinationState {
  sinceChange: number;
  /** The last time the engine looked for something to send there. */
  checkedAt: number | null;
  claimedAt: number | null;
  sentAt: number | null;
  /** In a row. */
  failures: number;
  failedAt: number | null;
  problem: Problem | null;
}

export interface Booking {
  notices: Notice[];
  /** Null when nothing is reserved: an agent shows, it does not send. */
  claimedAt: number | null;
}

/** Finds what a destination has not been told yet. */
export type Search = (
  now: number,
  sinceChange: number,
  told: Map<string, Told>,
) => Notice[];

/** What each destination was told, and the deadlines the user is done with. */
export class Deliveries {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  erase(): void {
    this.#db.exec(
      "DELETE FROM told; DELETE FROM done; DELETE FROM destination",
    );
  }

  state(name: string): DestinationState | null {
    const row = this.#db
      .prepare("SELECT * FROM destination WHERE name = ?")
      .get(name);
    if (!row) return null;
    return {
      sinceChange: Number(row.since_change),
      checkedAt: row.checked_at as number | null,
      claimedAt: row.claimed_at as number | null,
      sentAt: row.sent_at as number | null,
      failures: Number(row.failures),
      failedAt: row.failed_at as number | null,
      problem: row.problem
        ? new Problem(row.problem as ProblemCode, `${row.problem_detail ?? ""}`)
        : null,
    };
  }

  /**
   * What an agent has not shown yet. Throws while another program holds the
   * file: what is given could not be recorded, and better later than twice.
   */
  look(
    name: string,
    calendar: string,
    clock: () => number,
    alerts: boolean,
    search: Search,
  ): Notice[] {
    return atomically(this.#db, () => {
      const now = clock();
      const state = this.#open(name, calendar, now, alerts);
      return state
        ? search(now, state.sinceChange, this.#told(name, calendar))
        : [];
    });
  }

  /**
   * What to send now, booked for this process only. Null when there is
   * nothing, when another process is sending, or when the last failure is too
   * recent. The clock is read once the file is ours.
   */
  book(
    name: string,
    calendar: string,
    clock: () => number,
    alerts: boolean,
    search: Search,
  ): { notices: Notice[]; claimedAt: number } | null {
    return atomically(this.#db, () => {
      const now = clock();
      const state = this.#open(name, calendar, now, alerts);
      if (!state || isSending(state, now)) return null;
      const notices = search(
        now,
        state.sinceChange,
        this.#told(name, calendar),
      );
      if (notices.length === 0) return null;
      const isNew = notices.some(({ since }) => since > (state.failedAt ?? 0));
      if (!isNew && !isRetryDue(state, now)) return null;
      this.#db
        .prepare(
          "UPDATE destination SET claimed_at = ?, failures = ? WHERE name = ?",
        )
        .run(now, isNew ? 0 : state.failures, name);
      return { notices, claimedAt: now };
    });
  }

  /**
   * To call once the message has left. A process stopped in between leaves its
   * booking behind: the message leaves again later, rather than never.
   */
  sent(
    name: string,
    calendar: string,
    { notices, claimedAt }: Booking,
    now: number,
  ): void {
    atomically(this.#db, () => {
      // The user signed out meanwhile: what was erased must not come back.
      if (!this.state(name)) return;
      const save = this.#db.prepare(
        `INSERT OR REPLACE INTO told
          (destination, calendar, uid, start, delay, change)
          VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const { event, told } of notices) {
        const { start, delay, change } = told;
        save.run(name, calendar, event.uid, start, delay, change);
      }
      this.#db
        .prepare(
          `UPDATE destination SET sent_at = ?, failures = 0, failed_at = NULL,
            problem = NULL, problem_detail = NULL,
            claimed_at = nullif(claimed_at, ?) WHERE name = ?`,
        )
        .run(now, claimedAt, name);
    });
  }

  failed(name: string, claimedAt: number, now: number, problem: Problem): void {
    this.#db
      .prepare(
        `UPDATE destination SET claimed_at = NULL, failures = failures + 1,
          failed_at = ?, problem = ?, problem_detail = ?
          WHERE name = ? AND claimed_at = ?`,
      )
      .run(now, problem.code, problem.detail, name, claimedAt);
  }

  /** The identifiers of the events the user is done with. */
  done(calendar: string): Set<string> {
    const rows = this.#db
      .prepare("SELECT uid FROM done WHERE calendar = ?")
      .all(calendar);
    return new Set(rows.map(({ uid }) => `${uid}`));
  }

  setDone(calendar: string, uid: string, isDone: boolean): void {
    this.#db
      .prepare(
        isDone
          ? `INSERT OR IGNORE INTO done (calendar, uid)
              SELECT calendar, uid FROM event WHERE calendar = ? AND uid = ?`
          : "DELETE FROM done WHERE calendar = ? AND uid = ?",
      )
      .run(calendar, uid);
  }

  /** Null when the calendar has not been read, or was erased. */
  #open(
    name: string,
    calendar: string,
    now: number,
    alerts: boolean,
  ): DestinationState | null {
    const read = this.#db
      .prepare("SELECT read_at AS at FROM calendar WHERE id = ?")
      .get(calendar);
    if (typeof read?.at !== "number") return null;
    // Someone who has just arrived is only told what the last reading found.
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO destination (name, since_change)
          SELECT ?, coalesce(max(id), 0) FROM change WHERE detected_at < ?`,
      )
      .run(name, read.at);
    // Turned on again, alerts start from there.
    const upToNow = alerts
      ? ""
      : `, since_change =
          (SELECT max(since_change, coalesce(max(id), 0)) FROM change)`;
    this.#db
      .prepare(`UPDATE destination SET checked_at = ?${upToNow} WHERE name = ?`)
      .run(now, name);
    return this.state(name);
  }

  #told(name: string, calendar: string): Map<string, Told> {
    const rows = this.#db
      .prepare(
        `SELECT uid, start, delay, change FROM told
          WHERE destination = ? AND calendar = ?`,
      )
      .all(name, calendar);
    return new Map(
      rows.map(({ uid, ...told }) => [`${uid}`, told as unknown as Told]),
    );
  }
}

function isSending({ claimedAt }: DestinationState, now: number): boolean {
  return (
    claimedAt !== null &&
    !wasSetBack(claimedAt, now) &&
    now - claimedAt < ABANDONED_AFTER_MS
  );
}

function isRetryDue(state: DestinationState, now: number): boolean {
  const { failedAt } = state;
  if (failedAt === null || wasSetBack(failedAt, now)) return true;
  return now >= (nextTry(state) ?? Infinity);
}

/** Null when it will not be tried again before there is something new. */
export function nextTry({
  failures,
  failedAt,
}: DestinationState): number | null {
  const wait = RETRY_AFTER_MS[failures - 1];
  return failedAt === null || wait === undefined ? null : failedAt + wait;
}
