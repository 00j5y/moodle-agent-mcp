import { Store } from "../src/store.ts";
import { Turns } from "./writers.ts";

/** Writes whole readings one after the other until it is killed. */
const [, , file = "", length = "", name = ""] = process.argv;

const turns = new Turns();
await Store.use(file, async (store) => {
  for (let turn = 1; ; turn++) {
    // A far later time each turn, so that the next reading is always due.
    const now = (store.state("shared")?.attemptedAt ?? 0) + 3_600_000;
    turns.asks();
    const claimed = store.claimReading("shared", () => {
      turns.enters();
      return now;
    });
    if (claimed === null) {
      await turns.leaves();
      continue;
    }
    const events = Array.from({ length: 300 }, (_, index) => ({
      uid: `${index}`,
      title: `${name}${turn}`,
      description: "x".repeat(Number(length)),
      course: "",
      start: "2027-03-26",
      end: null,
    }));
    turns.asks();
    // Does nothing if the other process has claimed a reading meanwhile.
    store.saveReading("shared", now, { events, unreadable: 0 }, () => {
      turns.enters();
      turns.writes();
      return {
        changes: events.map((after) => ({
          kind: "added",
          before: null,
          after,
        })),
        missing: [],
      };
    });
    await turns.leaves();
  }
});
