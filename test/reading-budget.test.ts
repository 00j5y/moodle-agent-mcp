import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { compare } from "../src/changes.ts";
import type { DateSource } from "../src/date-source.ts";
import { Problem } from "../src/problem.ts";
import { updateCalendar } from "../src/reading.ts";
import { Store } from "../src/store.ts";
import { TimeZone } from "../src/timezone.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const zone = new TimeZone("Europe/Paris");
const START = Date.parse("2027-03-20T00:00:00Z");

let folder: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-"));
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

/** A source whose readings each take so many requests. */
function source(requests: () => number, fails = false): DateSource {
  return {
    id: "a",
    site: "https://moodle.example.org",
    isSession: true,
    dropsFutureDates: false,
    lookaheadMs: null,
    hideIn: (text) => text,
    pageOf: () => "",
    async read(_, onRequest) {
      for (let index = requests(); index > 0; index -= 1) onRequest?.();
      if (fails) throw new Problem("httpStatus", "503");
      return { events: [], unreadable: 0 };
    },
  };
}

/** A day with somebody asking every minute, then what Moodle was asked. */
async function oneDay(link: DateSource, asked: () => number) {
  return Store.use(join(folder, "calendar.db"), async (store) => {
    for (let now = START; now < START + DAY; now += MINUTE) {
      await updateCalendar(store, link, zone, () => now);
    }
    return asked();
  });
}

/** A visit every five minutes, the closest ever planned for a session. */
const KEEPING = DAY / (5 * MINUTE);

for (const fails of [false, true]) {
  const kind = fails ? "failing" : "good";
  for (const each of [1, 9, 56, 150, 340]) {
    test(`a day of ${kind} readings of ${each} requests stays under 1500`, async () => {
      let total = 0;
      let readings = 0;
      const link = source(() => {
        total += each;
        readings += 1;
        return each;
      }, fails);
      // The very first reading fails with nothing to show: it throws.
      const day = await oneDay(link, () => total);
      assert.ok(day + KEEPING <= 1500, `${day} + ${KEEPING} requests`);
      // Up to nine requests, a date that changes is seen as soon as before.
      if (!fails && each <= 9) assert.equal(readings, 96);
    });
  }
}

test("a long reading is not started again while it goes on", async () => {
  await Store.use(join(folder, "calendar.db"), async (store) => {
    let now = START;
    const clock = () => now;
    const claimedAt = store.claimReading("a", clock) as number;
    for (let request = 1; request <= 120; request += 1) {
      now += 25_000;
      store.keepReading("a", claimedAt, request, now);
      assert.equal(store.claimReading("a", clock), null, `after ${request}`);
    }
    // Its process died: what it asked is still waited for.
    now = claimedAt + 120 * 100_000 - 1;
    assert.equal(store.claimReading("a", clock), null);
    now += 1;
    assert.equal(store.claimReading("a", clock), now);
  });
});

test("an incomplete list never tells that a date was removed", () => {
  const known = {
    uid: "1@moodle.example.org",
    id: "1",
    title: "Devoir",
    description: "",
    course: "",
    start: "2027-03-25T10:00:00.000Z",
    end: null,
    isAbsent: false,
    missingSince: null,
  };
  const context = {
    now: START,
    zone,
    link: source(() => 0),
    previous: {
      attemptedAt: START,
      running: false,
      firstReadAt: START,
      readAt: START,
      unreadable: 0,
      incomplete: false,
      requests: 0,
      aliveAt: START,
      problem: null,
    },
  };
  const compared = (incomplete: boolean) =>
    compare(
      new Map([[known.uid, known]]),
      { events: [], unreadable: 0, incomplete },
      context,
    ).missing;
  assert.deepEqual(compared(false), [known.uid]);
  assert.deepEqual(compared(true), []);
});
