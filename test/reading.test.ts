import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { CalendarLink } from "../src/calendar-link.ts";
import type { Connections } from "../src/connections.ts";
import { get } from "../src/http.ts";
import { messagesFor } from "../src/messages.ts";
import { Presentation } from "../src/presentation.ts";
import { Problem, type ProblemCode } from "../src/problem.ts";
import { updateCalendar } from "../src/reading.ts";
import type { Settings } from "../src/settings.ts";
import { READ_EVERY_MS, RETRY_AFTER_MS } from "../src/spacing.ts";
import { withCalendar } from "../src/status.ts";
import { type CalendarState, Store } from "../src/store.ts";
import { TimeZone } from "../src/timezone.ts";
import type { FakeEvent } from "./fake-moodle/data.ts";
import {
  type FakeMoodle,
  type Fault,
  startFakeMoodle,
} from "./fake-moodle/server.ts";

const CALENDAR = "/moodle/calendar/export_execute.php";
const DAY_MS = 86_400_000;
const zone = new TimeZone("Europe/Paris");

let moodle: FakeMoodle;
let folder: string;
let file: string;
/** Time for both Moodle and the connector. */
let now: number;

beforeEach(async () => {
  now = Date.parse("2027-03-20T12:00:00Z");
  moodle = await startFakeMoodle({ now: () => new Date(now) });
  folder = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-"));
  file = join(folder, "calendar.db");
});

afterEach(async () => {
  await moodle.close();
  rmSync(folder, { recursive: true, force: true });
});

/** Every call opens the file again, as a restarted connector would. */
function read(url = moodle.calendarUrl): Promise<CalendarState> {
  const link = new CalendarLink(url);
  return Store.use(file, (store) =>
    updateCalendar(store, link, zone, () => now),
  );
}

/** Waits for the next reading, then says what changed since the start. */
async function readLater(wait = READ_EVERY_MS): Promise<string[]> {
  now += wait;
  assert.equal((await read()).problem, null);
  return news();
}

function news(url = moodle.calendarUrl): Promise<string[]> {
  return Store.use(file, (store) =>
    store
      .changes(new CalendarLink(url).id, 0)
      .map(({ kind, before, after }) => `${kind} ${(after ?? before)?.title}`),
  );
}

function known(): Promise<string[]> {
  return Store.use(file, (store) =>
    store
      .events(new CalendarLink(moodle.calendarUrl).id)
      .map(({ uid }) => uid.split("@")[0] ?? "")
      .sort(),
  );
}

function event(id: number): FakeEvent {
  const found = moodle.events.find((candidate) => candidate.id === id);
  assert.ok(found);
  return found;
}

function remove(id: number): void {
  moodle.events.splice(moodle.events.indexOf(event(id)), 1);
}

function add(id: number, days: number, summary = `Event ${id}`): void {
  const start = new Date(now + days * DAY_MS);
  const modified = new Date(now);
  moodle.events.push({ id, summary, description: "", start, modified });
}

test("the first reading is the reference, then each change is told once", async () => {
  await read();
  assert.deepEqual(await known(), ["101", "102", "103"]);
  assert.deepEqual(await news(), []);
  assert.deepEqual(await readLater(), [], "nothing changed");

  add(104, 5, "Quiz");
  assert.deepEqual(await readLater(), ["added Quiz"]);

  event(101).start = new Date("2027-03-30T21:59:00Z");
  event(101).summary = "TP1";
  remove(103);
  const expected = [
    "missing Réunion de groupe",
    "renamed TP1",
    "moved TP1",
    "added Quiz",
  ];
  assert.deepEqual(await readLater(), expected);
  assert.deepEqual(await readLater(), expected, "told once");

  const [, , moved] = await Store.use(file, (store) =>
    store.changes(new CalendarLink(moodle.calendarUrl).id, 0),
  );
  assert.equal(moved?.before?.start, "2027-03-26T22:59:00.000Z");
  assert.equal(moved?.after?.start, "2027-03-30T21:59:00.000Z");
});

/** Gives the file the shape that an older version of the connector made. */
function goBackTo(version: 1 | 2 | 3 | 4 | 5): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec(`ALTER TABLE calendar DROP COLUMN requests;
    ALTER TABLE calendar DROP COLUMN alive_at;
    ALTER TABLE calendar DROP COLUMN incomplete;
    PRAGMA user_version = ${version}`);
  if (version === 5) return db;
  db.exec("DROP TABLE refused");
  if (version === 4) return db;
  db.exec("DROP TABLE pause");
  if (version === 3) return db;
  db.exec(`DROP TABLE destination; DROP TABLE told; DROP TABLE done;
    ALTER TABLE event ADD COLUMN seen_at INTEGER NOT NULL DEFAULT 0;
    UPDATE event SET seen_at = calendar.read_at - 900000 * event.absent
      FROM calendar WHERE calendar.id = event.calendar;
    ALTER TABLE event DROP COLUMN absent`);
  return db;
}

test("the history of older versions is kept whole", async () => {
  await read();
  // One date is gone for sure, and another one cannot be read.
  remove(101);
  assert.equal((await readLater()).length, 1);
  const text = await (await fetch(moodle.calendarUrl)).text();
  const body = text.replace("UID:103@", "X-UID:103@");
  moodle.addFault({ path: CALENDAR, status: 200, body, times: 1 });
  await readLater();
  const everything = () =>
    Store.use(file, (store) => {
      const { id } = new CalendarLink(moodle.calendarUrl);
      return [store.state(id), store.events(id), store.changes(id, 0)] as const;
    });
  const before = await everything();
  assert.deepEqual(
    before[1].map(({ isAbsent, missingSince }) => [isAbsent, !missingSince]),
    [
      [true, false],
      [false, true],
      [true, true],
    ],
  );
  for (const version of [2, 3, 4, 5] as const) {
    goBackTo(version).close();
    assert.deepEqual(await everything(), before);
  }
  assert.deepEqual(await readLater(), await news(), "nothing more");
});

test("a reading only writes what changed", async () => {
  await read();
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE written (uid TEXT)");
  for (const [name, side] of [
    ["INSERT", "new"],
    ["UPDATE", "new"],
    ["DELETE", "old"],
  ]) {
    db.exec(`CREATE TRIGGER at_${name} AFTER ${name} ON event
      BEGIN INSERT INTO written VALUES (${side}.uid); END`);
  }
  const written = async () => {
    await readLater();
    const rows = db.prepare("SELECT DISTINCT uid FROM written").all();
    db.exec("DELETE FROM written");
    return rows.map(({ uid }) => `${uid}`.split("@")[0]);
  };
  assert.deepEqual(await written(), []);
  event(101).description = "Autre texte";
  assert.deepEqual(await written(), ["101"]);
  add(104, 5);
  event(102).summary = "TP";
  assert.deepEqual((await written()).sort(), ["102", "104"]);
  const gone = event(103);
  remove(103);
  assert.deepEqual(await written(), ["103"]);
  assert.deepEqual(await written(), [], "still gone");
  moodle.events.push(gone);
  assert.deepEqual(await written(), ["103"]);
  assert.deepEqual(await written(), []);

  // Long, and not kept twice more in each change of date.
  const { changes } =
    db
      .prepare("SELECT group_concat(before || after) changes FROM change")
      .get() ?? {};
  assert.match(`${changes}`, /"title":"TP"/);
  assert.doesNotMatch(`${changes}`, /"description"/);
  db.close();
});

test("a history kept with the codes of a web page is not told as renamed", async () => {
  add(104, 5, "Projet : graphes & chemins, n < 10");
  add(105, 6, "La balise &lt;b&gt;");
  await read();
  event(102).summary = "R & D";
  assert.deepEqual(await readLater(), ["renamed R & D"]);

  // As the first version wrote it: the text of Moodle, not decoded.
  const db = goBackTo(1);
  const encoded = (text: string) =>
    `replace(replace(replace(${text}, '&', '&amp;'), '<', '&lt;'), '>', '&gt;')`;
  db.exec(`UPDATE event SET title = ${encoded("title")}, course = ${encoded("course")};
    UPDATE change SET before = ${encoded("before")}, after = ${encoded("after")}`);
  const raw = () => JSON.stringify(db.prepare("SELECT title FROM event").all());
  assert.match(raw(), /graphes &amp; chemins/);

  assert.deepEqual(await readLater(), ["renamed R & D"], "nothing more");
  assert.match(raw(), /graphes & chemins, n < 10/);
  assert.match(raw(), /La balise <b>/);
  db.close();
  const [change] = await Store.use(file, (store) =>
    store.changes(new CalendarLink(moodle.calendarUrl).id, 0),
  );
  assert.equal(change?.after?.course, "RES&PROTO");
  assert.deepEqual(await readLater(), ["renamed R & D"], "decoded once only");
});

test("a date that only enters the exported period is not called new", async () => {
  add(1, 65, "Old");
  add(2, 62, "Seen late");
  await read();
  assert.deepEqual(await news(), []);

  // The connector stays closed for ten days, but for one failed reading.
  now += 8 * DAY_MS;
  moodle.addFault({ path: CALENDAR, status: 503, times: 1 });
  assert.equal((await read()).problem?.code, "httpStatus");
  add(3, 45, "New");
  add(4, 55, "Not sure it is new");
  assert.deepEqual((await readLater(2 * DAY_MS)).sort(), [
    "added New",
    "entered Not sure it is new",
    "entered Old",
    "entered Seen late",
  ]);
});

test("a date near the end of the exported period leaves a doubt", async () => {
  await read();
  const end = now + 60 * DAY_MS;
  const minute = 60_000;
  for (const [id, start] of [
    [1, end - 11 * minute],
    [2, end - 9 * minute],
    [3, end + 9 * minute],
    [4, end + 11 * minute],
  ] as const) {
    add(id, (start - now) / DAY_MS);
  }
  assert.deepEqual((await readLater()).sort(), [
    "added Event 1",
    "appeared Event 2",
    "appeared Event 3",
    "entered Event 4",
  ]);
});

test("a first sight is not called new when nothing proves it", async () => {
  // This link does not say how far the export goes.
  const custom = moodle.calendarUrl.replace("recentupcoming", "custom");
  await read(custom);
  add(1, 3);
  now += READ_EVERY_MS;
  await read(custom);
  assert.deepEqual(await news(custom), ["appeared Event 1"]);

  // The entry that could not be read may be the one that shows up.
  const text = await (await fetch(moodle.calendarUrl)).text();
  const body = text.replace(/DTSTART:20270326\w+/, "DTSTART:soon");
  moodle.addFault({ path: CALENDAR, status: 200, body, times: 1 });
  await read();
  assert.deepEqual(await readLater(), [`appeared ${event(101).summary}`]);

  // The date of the last reading makes no sense any more.
  now -= 10 * DAY_MS;
  add(2, 5);
  assert.equal((await readLater(0))[0], "appeared Event 2");
});

test("a longer event counts as moved, a new description does not", async () => {
  await read();
  event(103).minutes = 120;
  event(101).description = "Autre texte";
  assert.deepEqual(await readLater(), ["moved Réunion de groupe"]);
});

test("a date that comes back is told, with its new day if it moved", async () => {
  await read();
  const [first, second] = [event(101), event(102)];
  remove(101);
  remove(102);
  assert.equal((await readLater()).length, 2);
  second.start = new Date("2027-04-10T10:00:00Z");
  moodle.events.push(first, second);
  assert.deepEqual((await readLater()).slice(0, 2), [
    `moved ${second.summary}`,
    `returned ${first.summary}`,
  ]);
});

test("past dates that leave the export are not told as missing", async () => {
  await read();
  // 101 is due on the 26th: over, then out of the export 5 days later.
  assert.deepEqual(await readLater(6.6 * DAY_MS), []);
  assert.deepEqual(await readLater(5 * DAY_MS), []);
  const calendar = await (await fetch(moodle.calendarUrl)).text();
  assert.doesNotMatch(calendar, /UID:101@/, "it did leave the export");
  // Another one vanishes 5 minutes before it starts: too close to call.
  now = event(103).start.getTime() - 20 * 60_000 - READ_EVERY_MS;
  await readLater();
  remove(103);
  assert.deepEqual(await readLater(), []);
});

test("a date put off beyond the export is only « no longer visible »", async () => {
  await read();
  event(102).start = new Date(now + 90 * DAY_MS);
  assert.deepEqual(await readLater(), [`missing ${event(102).summary}`]);
  assert.deepEqual(await readLater(40 * DAY_MS), [
    `moved ${event(102).summary}`,
    `missing ${event(102).summary}`,
  ]);
});

test("links to next week or next month drop future dates in silence", async () => {
  for (const preset of ["weeknext", "monthnext"]) {
    moodle.events.length = 0;
    add(1, 3);
    add(2, 5);
    const url = moodle.calendarUrl.replace("recentupcoming", preset);
    await read(url);
    remove(1);
    now += READ_EVERY_MS;
    await read(url);
    assert.deepEqual(await news(url), [], preset);
    add(3, 4);
    now += READ_EVERY_MS;
    await read(url);
    assert.deepEqual(await news(url), ["appeared Event 3"], preset);
  }
});

test("an entry that cannot be read makes nothing look missing", async () => {
  await read();
  const text = await (await fetch(moodle.calendarUrl)).text();
  moodle.addFault({
    path: CALENDAR,
    status: 200,
    body: text.replace("DTSTART:20270326T225900Z", "DTSTART:soon"),
    times: 1,
  });
  assert.deepEqual(await readLater(), []);
  assert.deepEqual(await known(), ["101", "102", "103"]);
});

test("a clock set back does not confirm a date nobody saw again", async () => {
  await read();
  const text = await (await fetch(moodle.calendarUrl)).text();
  moodle.addFault({
    path: CALENDAR,
    status: 200,
    // The first date is gone, and an entry makes no sense.
    body: text.replace("DTSTART:20270326T225900Z", "DTSTART:soon"),
  });
  now -= 3_600_000;
  const state = await read();
  const present = new Presentation(messagesFor("en"), zone, now);
  const { deadlines } = await Store.use(file, (store) => {
    const events = store.events(new CalendarLink(moodle.calendarUrl).id);
    return JSON.parse(present.deadlines(state, events, 30));
  });
  assert.equal(deadlines.length, 3);
  assert.match(deadlines[0].state, /^Not confirmed/);
  assert.equal(deadlines[1].state, undefined);
});

test("a failed reading keeps what was known and says what went wrong", async () => {
  await read();
  const text = await (await fetch(moodle.calendarUrl)).text();
  const cases: [ProblemCode, Omit<Fault, "path">][] = [
    ["linkRefused", { status: 200, body: "Invalid authentication" }],
    ["notCalendar", { status: 200, body: "<!doctype html><p>Sign in" }],
    ["notCalendar", { status: 200, body: "" }],
    ["truncated", { status: 200, body: text.slice(0, text.length / 2) }],
    ["tooBig", { status: 200, body: text + "X".repeat(5_000_000) }],
    ["httpStatus", { status: 503 }],
    ["httpStatus", { status: 304 }],
    ["redirected", { status: 303, headers: { location: moodle.url } }],
    ["network", { drop: "before" }],
    ["network", { drop: "midway" }],
  ];
  for (const [code, fault] of cases) {
    moodle.addFault({ path: CALENDAR, ...fault });
    now += READ_EVERY_MS;
    const readAt = now;
    const { problem, readAt: lastGood } = await read();
    const said = `${problem?.detail} after ${JSON.stringify(fault).slice(0, 80)}`;
    assert.equal(problem?.code, code, said);
    assert.ok(lastGood && lastGood < readAt, "the data keeps its age");
    assert.deepEqual(await known(), ["101", "102", "103"]);
    moodle.clearFaults();
    now += RETRY_AFTER_MS;
    assert.equal((await read()).problem, null);
  }
  assert.deepEqual(await news(), [], "no failure looks like a change");
});

test("a connection that Moodle has closed since is not used again", async () => {
  const served = new Set<Socket>();
  const server = createServer(({ socket }, response) => {
    if (served.has(socket)) return socket.resetAndDestroy();
    served.add(socket);
    response.setHeader("connection", "keep-alive");
    response.end("");
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const { port } = server.address() as AddressInfo;
  try {
    for (const _ of [1, 2, 3]) {
      const { status } = await get(new URL(`http://127.0.0.1:${port}/`));
      assert.equal(status, 200);
    }
    assert.equal(served.size, 3);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("a slow Moodle is given up on", async () => {
  moodle.addFault({ path: CALENDAR, delayMs: 5_000 });
  await assert.rejects(
    new CalendarLink(moodle.calendarUrl).download(50),
    (error) => error instanceof Problem && error.code === "timeout",
  );
});

test("an empty calendar is a good reading", async () => {
  moodle.events.length = 0;
  const { problem, readAt } = await read();
  assert.deepEqual([problem, readAt], [null, now]);
  add(1, 3);
  assert.deepEqual(await readLater(), ["added Event 1"]);
});

test("never follows a redirect, even on the same site", async () => {
  const elsewhere = await startFakeMoodle();
  try {
    for (const location of [elsewhere.calendarUrl, moodle.calendarUrl]) {
      moodle.requests.length = 0;
      const headers = { location };
      moodle.addFault({ path: CALENDAR, status: 302, headers, times: 1 });
      assert.equal((await read()).problem?.code, "redirected");
      assert.equal(moodle.requests.length, 1);
      now += READ_EVERY_MS;
    }
    assert.deepEqual(elsewhere.requests, []);
  } finally {
    await elsewhere.close();
  }
});

test("a reading that cannot be saved whole changes nothing", async () => {
  await read();
  const { id } = new CalendarLink(moodle.calendarUrl);
  const saved = () =>
    Store.use(file, (store) => [store.events(id), store.state(id)?.readAt]);
  const before = await saved();
  const db = new DatabaseSync(file);
  // As a full disk would, once the dates are written but not the changes.
  db.exec(`CREATE TRIGGER full BEFORE INSERT ON change
    BEGIN SELECT RAISE(ABORT, 'full'); END`);
  add(104, 5, "Quiz");
  remove(101);
  now += READ_EVERY_MS;
  await assert.rejects(
    read(),
    (error) => error instanceof Problem && error.code === "storeUnavailable",
  );
  assert.deepEqual(await saved(), before);
  db.exec("DROP TRIGGER full");
  db.close();
  assert.equal((await readLater()).length, 2, "both are told in the end");
});

test("reads once per interval, sooner after a failure", async () => {
  // What the README promises to the site.
  assert.equal(READ_EVERY_MS, 15 * 60_000);
  assert.equal(RETRY_AFTER_MS, 60_000);
  const count = async (wait: number) => {
    now += wait;
    moodle.requests.length = 0;
    await Promise.all([read(), read(), read()]);
    return moodle.requests.length;
  };
  assert.equal(await count(0), 1);
  assert.equal(await count(READ_EVERY_MS - 1), 0);
  assert.equal(await count(1), 1);
  moodle.addFault({ path: CALENDAR, status: 500, times: 1 });
  assert.equal(await count(READ_EVERY_MS), 1);
  assert.equal(await count(RETRY_AFTER_MS - 1), 0);
  assert.equal(await count(1), 1);
  assert.equal(await count(-DAY_MS), 1, "the clock was set back");
});

test("signing out during a reading leaves nothing behind", async () => {
  const link = new CalendarLink(moodle.calendarUrl);
  const left = () =>
    Store.use(file, (store) => [store.state(link.id), store.events(link.id)]);
  // The very first reading: the second agent waits for the first one.
  moodle.addFault({ path: CALENDAR, delayMs: 1_500, times: 1 });
  const readings = Promise.allSettled([read(), read()]);
  while (moodle.requests.length === 0) await sleep(10);
  await Store.erase(file);
  for (const reading of await readings) {
    assert.equal(reading.status, "rejected");
    assert.equal(reading.reason.code, "interrupted");
  }
  assert.deepEqual(await left(), [null, []]);

  // The link had been taken, and was erased before the reading was booked.
  moodle.requests.length = 0;
  const readAfter = (isCurrent: () => Promise<boolean>) =>
    Store.use(file, (store) =>
      updateCalendar(store, link, zone, () => now, isCurrent),
    );
  const interrupted = { code: "interrupted" };
  await assert.rejects(
    readAfter(async () => false),
    interrupted,
  );
  await assert.rejects(
    readAfter(() => Promise.reject(new Problem("storeBusy"))),
    { code: "storeBusy" },
  );
  assert.deepEqual(moodle.requests, []);
  assert.deepEqual(await left(), [null, []]);

  // A link that was only changed keeps its history.
  await read();
  now += READ_EVERY_MS;
  await assert.rejects(
    readAfter(async () => false),
    interrupted,
  );
  assert.equal(moodle.requests.length, 1);
  assert.deepEqual(await known(), ["101", "102", "103"]);
  now += READ_EVERY_MS;
  assert.equal((await read()).readAt, now, "nothing is left as going on");
});

test("a tool that took the link before signing out keeps nothing", async () => {
  const link = new CalendarLink(moodle.calendarUrl);
  let asked = 0;
  const connections = {
    async calendarLink() {
      asked += 1;
      if (asked > 1) throw new Problem("notConfigured");
      return link;
    },
  } as unknown as Connections;
  const settings = { zone, dataFile: file } as Settings;
  await assert.rejects(
    withCalendar(connections, settings, messagesFor("en"), () => "read"),
    { code: "interrupted" },
  );
  assert.deepEqual(moodle.requests, []);
  assert.equal(await Store.use(file, (store) => store.state(link.id)), null);
});

test("a reading whose process died, or slept, does no harm", async () => {
  await read();
  const { id } = new CalendarLink(moodle.calendarUrl);
  now += READ_EVERY_MS;
  const sleeper = now;
  await Store.use(file, async (store) => {
    assert.equal(
      store.claimReading(id, () => sleeper),
      sleeper,
    );
    assert.equal((await read()).running, true, "answers with what is known");
    add(104, 5, "Quiz");
    assert.deepEqual(await readLater(60_000), ["added Quiz"]);

    const outdated = { events: [], unreadable: 0 };
    store.saveReading(id, sleeper, outdated, () => assert.fail("used"));
    store.saveFailure(id, sleeper, new Problem("timeout"));
    assert.equal(store.state(id)?.problem, null);
    // The same, while another process is in the middle of its turn.
    assert.ok(store.claimReading(id, () => now + READ_EVERY_MS));
    store.saveReading(id, sleeper, outdated, () => assert.fail("used"));
    store.saveFailure(id, sleeper, new Problem("timeout"));
    assert.equal(store.state(id)?.running, true);
  });
  assert.deepEqual(await known(), ["101", "102", "103", "104"]);
});

test("a new key keeps the calendar, another calendar starts afresh", async () => {
  await read();
  const { id } = new CalendarLink(moodle.calendarUrl);
  const renewed = moodle.calendarUrl.replace(/authtoken=\w+/, "authtoken=new");
  assert.equal(new CalendarLink(renewed).id, id);
  const other = moodle.calendarUrl.replace(
    "preset_what=all",
    "preset_what=courses",
  );
  await read(other);
  assert.deepEqual(await news(other), []);
});

test("accepts https links only, except on this machine", () => {
  const refused = (link: string) => {
    try {
      new CalendarLink(link);
    } catch (error) {
      return error instanceof Problem && error.code;
    }
  };
  assert.equal(refused("https://moodle.example.org/calendar"), undefined);
  assert.equal(refused("http://localhost:8000/calendar"), undefined);
  assert.equal(refused("http://moodle.example.org/calendar"), "insecureLink");
  assert.equal(refused("http://localhost.example.org/"), "insecureLink");
  assert.equal(refused("file:///etc/passwd"), "insecureLink");
  assert.equal(refused("webcal://moodle.example.org/"), "insecureLink");
  assert.equal(refused("https://me:key@moodle.example.org/"), "badLink");
  assert.equal(refused("moodle.example.org/calendar"), "badLink");
});

for (const [name, silent, detail] of [
  ["killed", 60_000, /\d/],
  ["still going on", 0, /^$/],
] as const) {
  test(`a first reading ${name} is not waited for`, {
    timeout: 45_000,
  }, async () => {
    const link = new CalendarLink(moodle.calendarUrl);
    const then = Date.now() - silent;
    await Store.use(file, (store) => {
      const claimedAt = store.claimReading(link.id, () => then) as number;
      store.keepReading(link.id, claimedAt, 56, then);
    });
    const connections = {
      calendarLink: async () => link,
    } as unknown as Connections;
    const settings = { zone, dataFile: file } as Settings;
    const started = performance.now();
    await assert.rejects(
      withCalendar(connections, settings, messagesFor("en"), () => "read"),
      { code: "notReadYet", detail },
    );
    assert.ok(performance.now() - started < 30_000);
    assert.deepEqual(moodle.requests, [], "nothing more asked of Moodle");
  });
}
