import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { atomically } from "./private-file.ts";
import { isFinal, Problem, type ProblemCode } from "./problem.ts";
import type { Notice, Told } from "./reminders.ts";
import { wasSetBack } from "./spacing.ts";

/** Longer than sending can last: past this, its process has died. */
const ABANDONED_AFTER_MS = 2 * 60_000;
/** How long to wait after each failure. After the last, no more tries. */
export const RETRY_AFTER_MS = [1, 5, 15, 60, 240, 480, 720].map(
  (min) => min * 60_000,
);
/** No service has a good reason to ask for more. */
const MAX_PAUSE_MS = 24 * 60 * 60_000;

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
/** Services that asked to be left alone for a while. */
export const PAUSE_TABLE = `
CREATE TABLE pause (
  destination TEXT PRIMARY KEY,
  asked_at INTEGER NOT NULL,
  until INTEGER NOT NULL
) STRICT;
`;
/** What a service refused, so that it does not hold the rest back. */
export const REFUSED_TABLE = `
CREATE TABLE refused (
  destination TEXT NOT NULL,
  calendar TEXT NOT NULL,
  uid TEXT NOT NULL,
  notice TEXT NOT NULL,
  problem TEXT NOT NULL,
  problem_detail TEXT NOT NULL,
  PRIMARY KEY (destination, calendar, uid)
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
  /** Nothing leaves before, not even something new. */
  pausedUntil: number | null;
}

export interface Booking {
  notices: Notice[];
  /** Null when nothing is reserved: an agent shows, it does not send. */
  claimedAt: number | null;
}

/** Something is due there, but it is not the time to try. */
export interface Held {
  /** Why the last message did not leave. */
  problem: Problem | null;
  /** Null when it will not be tried again before there is something new. */
  nextTry: number | null;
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
      `DELETE FROM told; DELETE FROM done; DELETE FROM destination;
        DELETE FROM pause; DELETE FROM refused`,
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
      pausedUntil: this.#pause(name)?.until ?? null,
    };
  }

  /** How long the service still has to be left alone. */
  pauseLeft(name: string, now: number): number {
    const pause = this.#pause(name);
    if (!pause || wasSetBack(pause.askedAt, now)) return 0;
    return Math.max(0, pause.until - now);
  }

  pause(name: string, now: number, waitMs: number): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO pause (destination, asked_at, until)
          VALUES (?, ?, ?)`,
      )
      .run(name, now, now + Math.min(waitMs, MAX_PAUSE_MS));
  }

  /** It works, or it was set up again: earlier troubles say nothing more. */
  forgetFailures(name: string): void {
    atomically(this.#db, () => {
      this.#db
        .prepare(
          `UPDATE destination SET failures = 0, failed_at = NULL,
            problem = NULL, problem_detail = NULL WHERE name = ?`,
        )
        .run(name);
      for (const table of ["pause", "refused"]) {
        this.#db
          .prepare(`DELETE FROM ${table} WHERE destination = ?`)
          .run(name);
      }
    });
  }

  /** Removed by the user. It starts afresh if it comes back. */
  forget(name: string): void {
    atomically(this.#db, () => {
      for (const [table, column] of [
        ["destination", "name"],
        ["told", "destination"],
        ["pause", "destination"],
        ["refused", "destination"],
      ]) {
        this.#db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(name);
      }
    });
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
        ? search(now, state.sinceChange, this.told(name, calendar))
        : [];
    });
  }

  /**
   * What to send now, booked for this process only, or why it has to wait.
   * Null when there is nothing, or when another process is sending. The clock
   * is read once the file is ours.
   */
  book(
    name: string,
    calendar: string,
    clock: () => number,
    alerts: boolean,
    search: Search,
  ): { notices: Notice[]; claimedAt: number } | { held: Held } | null {
    return atomically(this.#db, () => {
      const now = clock();
      const state = this.#open(name, calendar, now, alerts);
      if (!state || isSending(state, now)) return null;
      const notices = search(now, state.sinceChange, this.told(name, calendar));
      if (notices.length === 0) return null;
      const isNew = notices.some(({ since }) => since > (state.failedAt ?? 0));
      const left = this.pauseLeft(name, now);
      const from = isNew || isRetryDue(state, now) ? now : nextTry(state);
      if (left > 0 || from !== now) {
        const { problem } = state;
        const next = from && Math.max(from, now + left);
        return { held: { problem, nextTry: next } };
      }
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
      const accept = this.#db.prepare(
        `DELETE FROM refused
          WHERE destination = ? AND calendar = ? AND uid = ?`,
      );
      for (const { event, told } of notices) {
        const { start, delay, change } = told;
        save.run(name, calendar, event.uid, start, delay, change);
        accept.run(name, calendar, event.uid);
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
    atomically(this.#db, () => {
      const { changes } = this.#db
        .prepare(
          `UPDATE destination SET claimed_at = NULL, failures = failures + 1,
            failed_at = ?, problem = ?, problem_detail = ?
            WHERE name = ? AND claimed_at = ?`,
        )
        .run(now, problem.code, problem.detail, name, claimedAt);
      // Otherwise it was erased or removed by the user meanwhile.
      if (changes > 0 && problem.waitMs > 0) {
        this.pause(name, now, problem.waitMs);
      }
    });
  }

  /**
   * The service answered, and does not want this message. Alone in it, a
   * reminder is set aside. Among others, nobody knows yet which one it is.
   */
  refused(
    name: string,
    calendar: string,
    { notices, claimedAt }: Booking,
    problem: Problem,
  ): void {
    atomically(this.#db, () => {
      const { changes } = this.#db
        .prepare(
          `UPDATE destination SET claimed_at = NULL, failures = 0,
            failed_at = NULL, problem = NULL, problem_detail = NULL
            WHERE name = ? AND claimed_at = ?`,
        )
        .run(name, claimedAt);
      const [notice, ...others] = notices;
      if (changes === 0 || !notice || others.length > 0) return;
      this.#db
        .prepare(
          `INSERT OR REPLACE INTO refused
            (destination, calendar, uid, notice, problem, problem_detail)
            VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          name,
          calendar,
          notice.event.uid,
          contentOf(notice),
          problem.code,
          problem.detail,
        );
    });
  }

  /**
   * Tells why this very reminder was refused, null when it was not. Null when
   * nothing was: most of the time, there is no need to look.
   */
  refusals(
    name: string,
    calendar: string,
  ): ((notice: Notice) => Problem | null) | null {
    const rows = this.#db
      .prepare(
        `SELECT uid, notice, problem, problem_detail AS detail FROM refused
          WHERE destination = ? AND calendar = ?`,
      )
      .all(name, calendar);
    if (rows.length === 0) return null;
    const known = new Map(rows.map((row) => [`${row.uid}`, row]));
    return (notice) => {
      const row = known.get(notice.event.uid);
      return row?.notice === contentOf(notice)
        ? new Problem(row.problem as ProblemCode, `${row.detail}`)
        : null;
    };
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

  #pause(name: string): { askedAt: number; until: number } | null {
    const row = this.#db
      .prepare("SELECT asked_at, until FROM pause WHERE destination = ?")
      .get(name);
    return row
      ? { askedAt: Number(row.asked_at), until: Number(row.until) }
      : null;
  }

  told(name: string, calendar: string): Map<string, Told> {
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

/** Another content, or the next reminder, deserves another try. */
function contentOf({ kind, event, told }: Notice): string {
  const { title, course, start, end } = event;
  const content = [kind, title, course, start, end, told.delay];
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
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
  problem,
  pausedUntil,
}: DestinationState): number | null {
  const wait = RETRY_AFTER_MS[failures - 1];
  if (failedAt === null || wait === undefined) return null;
  if (problem && isFinal(problem)) return null;
  return Math.max(failedAt + wait, pausedUntil ?? 0);
}
