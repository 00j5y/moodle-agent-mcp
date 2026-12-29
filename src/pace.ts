import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { atomically, fileProblem, openDatabase } from "./private-file.ts";
import { Problem } from "./problem.ts";

/** Between the end of a request and the next one. */
const PAUSE_MS = 1000;
/** Longer than any request: an agent that stops must not block the others. */
const LEASE_MS = 45_000;
const PATIENCE_MS = 30_000;
const POLL_MS = 100;

const TABLES = `
CREATE TABLE turn (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT NOT NULL,
  free_at INTEGER NOT NULL
) STRICT;
INSERT INTO turn VALUES (1, '', 0);
`;
const SCHEMA = { version: 1, tables: TABLES, waitMs: 5000 };

/**
 * One request to Moodle at a time, with a pause in between, for all the agents
 * of this computer. Its file only holds the instant of the next turn.
 */
export class Pace {
  readonly #path: string;
  readonly #pauseMs: number;
  readonly #patienceMs: number;
  /** Requests of this agent wait here, in order, instead of on the file. */
  #last: Promise<unknown> = Promise.resolve();

  constructor(path: string, pauseMs = PAUSE_MS, patienceMs = PATIENCE_MS) {
    this.#path = path;
    this.#pauseMs = pauseMs;
    this.#patienceMs = patienceMs;
  }

  turn<T>(run: () => Promise<T>): Promise<T> {
    const mine = this.#last.then(() => this.#take(run));
    this.#last = mine.catch(() => {});
    return mine;
  }

  async #take<T>(run: () => Promise<T>): Promise<T> {
    const owner = randomUUID();
    const until = performance.now() + this.#patienceMs;
    while (!this.#claim(owner)) {
      if (performance.now() > until) throw new Problem("busy");
      await sleep(POLL_MS);
    }
    try {
      return await run();
    } finally {
      this.#change(
        "UPDATE turn SET owner = '', free_at = ? WHERE owner = ?",
        Date.now() + this.#pauseMs,
        owner,
      );
    }
  }

  #claim(owner: string): boolean {
    const now = Date.now();
    // Further than any wait: the clock was set back since then.
    const changed = this.#change(
      `UPDATE turn SET owner = ?, free_at = ?
        WHERE free_at <= ? OR free_at > ?`,
      owner,
      now + LEASE_MS,
      now,
      now + LEASE_MS + this.#pauseMs,
    );
    return changed > 0;
  }

  #change(command: string, ...values: (string | number)[]): number {
    try {
      const db = openDatabase(this.#path, SCHEMA);
      try {
        return atomically(db, () =>
          Number(db.prepare(command).run(...values).changes),
        );
      } finally {
        db.close();
      }
    } catch (error) {
      throw fileProblem(error, this.#path);
    }
  }
}
