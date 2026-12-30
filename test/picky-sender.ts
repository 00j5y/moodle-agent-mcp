import { appendFileSync } from "node:fs";
import { Picky } from "./picky.ts";
import { pass } from "./reminders.ts";

/** Stopped at once during one of its tries, before the service answers. */
const [, , file = "", calendarUrl = "", now = "", log = "", last = ""] =
  process.argv;

const picky = new Picky((title) => title === "Refused");
let tries = 0;
picky.act = (titles) => {
  if (++tries === Number(last)) {
    process.kill(process.pid, "SIGKILL");
    // Not at once on every system.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
  }
  if (!titles.some(picky.refuses))
    appendFileSync(log, `${titles.join("\n")}\n`);
};
await pass({ file, calendarUrl, now: () => Number(now) }, [picky]);
