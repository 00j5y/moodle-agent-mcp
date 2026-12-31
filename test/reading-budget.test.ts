import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, before, beforeEach, test } from "node:test";
import { compare } from "../src/changes.ts";
import type { DateSource } from "../src/date-source.ts";
import { Problem } from "../src/problem.ts";
import { updateCalendar } from "../src/reading.ts";
import { Store } from "../src/store.ts";
import { TimeZone } from "../src/timezone.ts";
import { Home } from "./agent.ts";
import { startFakeMoodle } from "./fake-moodle/server.ts";
import { connect } from "./fake-moodle/signed-in.ts";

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

/**
 * What keeping a session of five minutes asks in a day, as the product visits
 * it: the shortest delay that the limit is promised for.
 */
async function keeping(): Promise<number> {
  const home = new Home();
  const moodle = await startFakeMoodle();
  moodle.sessionTimeout = 300;
  try {
    const connections = await connect(home, moodle, "session");
    const next = await connections.keepSession(() => Date.now());
    assert.ok(next, "a session is kept");
    // A visit is made a little early or late, never more often than planned.
    return (
      Math.ceil(DAY / Math.round(next / 1000) / 1000) * moodle.requests.length
    );
  } finally {
    await moodle.close();
    home.remove();
  }
}

let visits: number;

before(async () => {
  visits = await keeping();
});

for (const fails of [false, true]) {
  const kind = fails ? "failing" : "good";
  for (const each of [1, 7, 56, 150, 200]) {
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
      assert.ok(day + visits <= 1500, `${day} + ${visits} requests`);
      // Up to seven requests, a date that changes is seen as soon as before.
      if (!fails && each <= 7) assert.equal(readings, 96);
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
    now = claimedAt + 120 * 120_000 - 1;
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
