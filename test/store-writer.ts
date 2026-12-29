import { setTimeout as sleep } from "node:timers/promises";
import { Store } from "../src/store.ts";

/** Writes whole readings one after the other until it is killed. */
const [, , file = "", name = ""] = process.argv;

await Store.use(file, async (store) => {
  let took = 0;
  for (let turn = 0; ; ) {
    // SQLite does not queue: a pause as long as the writing, however slow the
    // computer, gives the other process its turn.
    await sleep(Math.max(5, took));
    const started = performance.now();
    // A far later time each turn, so that the next reading is always due.
    const now = (store.state("shared")?.attemptedAt ?? 0) + 3_600_000;
    if (store.claimReading("shared", () => now) === null) continue;
    turn++;
    const events = Array.from({ length: 300 }, (_, index) => ({
      uid: `${index}`,
      title: `${name}${turn}`,
      description: "x".repeat(200),
      course: "",
      start: "2027-03-26",
      end: null,
    }));
    store.saveReading("shared", now, { events, unreadable: 0 }, () => ({
      changes: events.map((after) => ({ kind: "added", before: null, after })),
      missing: [],
    }));
    took = performance.now() - started;
    if (turn === 1) console.log("writing");
  }
});
