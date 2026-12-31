import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { type Report, setAside } from "../src/engine.ts";
import { Problem } from "../src/problem.ts";
import type { ReminderSettings } from "../src/reminder-settings.ts";
import { Store } from "../src/store.ts";
import type { FakeEvent } from "./fake-moodle/data.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { Picky } from "./picky.ts";
import {
  DAY,
  HOUR,
  MINUTE,
  pass as passOf,
  passTimes,
  type Setting,
  withDates,
} from "./reminders.ts";

// A service that does not want one message still gets all the others.

const NOON = Date.parse("2027-05-10T12:00:00Z");
/** Ten, and what it takes to find the one refused among twenty. */
const MOST_TRIES = 16;
const SETTINGS: ReminderSettings = {
  before: ["7d", "2d", "3h"],
  changes: true,
  quiet: null,
  destinations: [],
};

let moodle: FakeMoodle;
let folder: string;
let now: number;
let setting: Setting;
let picky: Picky;

beforeEach(async () => {
  now = NOON;
  moodle = await startFakeMoodle({ now: () => new Date(now) });
  moodle.events.length = 0;
  folder = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-"));
  setting = {
    file: join(folder, "calendar.db"),
    calendarUrl: moodle.calendarUrl,
    now: () => now,
  };
  picky = new Picky((title) => title.startsWith("Refused"));
});

afterEach(async () => {
  await moodle.close();
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

function add(summary: string, inMs: number): FakeEvent {
  const event = {
    id: moodle.events.length + 1,
    summary,
    description: "",
    start: new Date(now + inMs),
    modified: new Date(now),
  };
  moodle.events.push(event);
  return event;
}

function numbered(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `TP${index + 1}`);
}

/** One pass, `inMs` later: what was tried and accepted, and the report. */
async function pass(inMs = 0, settings: Partial<ReminderSettings> = {}) {
  now += inMs;
  const reports = await passOf(setting, [picky], settings);
  const { refused, ...report } = reports[0] as Report;
  const { tries, accepted, times } = picky.take();
  const titles = refused.map(({ notice }) => notice.event.title);
  const news = refused.filter(({ isNew }) => isNew);
  return { ...report, tries, accepted, times, refused: titles, news };
}

/** What `status` finds. */
function aside(): Promise<string[]> {
  return withDates(setting, (calendar) =>
    setAside(calendar, SETTINGS, "picky", now).map(
      ({ notice }) => notice.event.title,
    ),
  );
}

function forgetFailures(): Promise<void> {
  return withDates(setting, ({ store }) =>
    store.deliveries.forgetFailures("picky"),
  );
}

test("one title refused for 3 days holds nothing back", async () => {
  add("Refused", 3 * DAY + HOUR);
  add("TP1", 3 * DAY + 2 * HOUR);
  const left: [number, string[]][] = [];
  const tried: number[] = [];
  // Twice a day, and around the times when something is due.
  const dues = [25, 26, 70, 71].map((hour) => hour * HOUR);
  const times = [0, 10 * HOUR, ...passTimes(0, DAY / 2, 3 * DAY, dues)];
  for (const time of times.sort((a, b) => a - b)) {
    now = NOON + time;
    const hour = time / HOUR;
    if (hour === 10) add("New", 5 * DAY);
    const { tries, accepted } = await pass();
    if (accepted.length > 0) left.push([hour, accepted]);
    if (tries.flat().includes("Refused")) tried.push(hour);
  }
  assert.deepEqual(left, [
    [0, ["TP1"]],
    [10, ["New"]],
    [26, ["TP1"]],
    [71, ["TP1"]],
  ]);
  // Once for each of its reminders: 7 days, 2 days and 3 hours before.
  assert.deepEqual(tried, [0, 25, 70]);
});

test("the last reminder is known: no other one tries again", async () => {
  const lasts = async (settings: Partial<ReminderSettings> = {}) => {
    const { news } = await pass(0, settings);
    const known = news.map(({ notice, isLast }) => [
      notice.event.title,
      isLast,
    ]);
    return Object.fromEntries(known);
  };
  const event = add("Refused", 3 * DAY + HOUR);
  add("Refused 2", 3 * HOUR + MINUTE);
  add("Refused 3", 3 * HOUR);
  assert.deepEqual(await lasts(), {
    Refused: false,
    "Refused 2": false,
    "Refused 3": true,
  });
  now += MINUTE;
  assert.deepEqual(await lasts(), { "Refused 2": true });
  now += 2 * DAY;
  assert.deepEqual(await lasts(), { Refused: false });
  now += DAY - 2 * HOUR;
  assert.deepEqual(await lasts(), { Refused: true });

  // Another date starts again, but not when 3 hours before is turned off.
  event.start = new Date(now + DAY);
  event.modified = new Date(now);
  now += HOUR;
  assert.deepEqual(await lasts({ before: ["7d", "2d"] }), { Refused: true });
});

test("the alert of a date that went away has nothing after it", async () => {
  const event = add("Refused", 5 * DAY);
  add("TP1", 6 * DAY);
  picky = new Picky(() => false);
  await pass();
  picky = new Picky(() => true);
  moodle.events.splice(moodle.events.indexOf(event), 1);
  const { news } = await pass(HOUR);
  const known = news.map(({ notice, isLast }) => [notice.kind, isLast]);
  assert.deepEqual(known, [["missing", true]]);
});

test("the one refused is found, wherever it is", async () => {
  for (const at of [0, 1, 9, 10, 18, 19, 20, 44]) {
    rmSync(setting.file, { force: true });
    moodle.events.length = 0;
    const titles = numbered(45);
    titles[at] = "Refused";
    for (const title of titles) add(title, 5 * DAY);
    const first = await pass();
    const second = await pass(MINUTE);
    const others = titles.filter((title) => title !== "Refused");
    assert.deepEqual(
      [...first.accepted, ...second.accepted].sort(),
      others.sort(),
      `once each, with the refused one at ${at}`,
    );
    assert.ok(first.tries.length <= MOST_TRIES, `${first.tries.length}`);
    const { tries } = await pass(MINUTE);
    assert.deepEqual(tries, [], "nothing goes round in circles");
    assert.deepEqual(await aside(), ["Refused"]);
  }
});

test("several refused ones end up aside, and the rest leaves", async () => {
  const titles = numbered(40).map((title, index) =>
    index % 7 === 3 ? `Refused ${title}` : title,
  );
  for (const title of titles) add(title, 5 * DAY);
  const accepted: string[] = [];
  const news: string[] = [];
  // One hour: close together while something leaves, then far apart.
  for (const minutes of [5, 5, 5, 5, 20, 20]) {
    const report = await pass(minutes * MINUTE);
    assert.ok(report.tries.length <= MOST_TRIES, `${report.tries.length}`);
    const wasAnyRefused = report.tries.flat().length > report.accepted.length;
    assert.equal(report.news.length > 0, wasAnyRefused, "never left unsaid");
    accepted.push(...report.accepted);
    news.push(...report.news.map(({ notice }) => notice.event.title));
  }
  const isRefused = (title: string) => title.startsWith("Refused");
  assert.deepEqual(
    accepted.sort(),
    titles.filter((title) => !isRefused(title)).sort(),
  );
  assert.deepEqual(news.sort(), titles.filter(isRefused).sort(), "said once");
  assert.deepEqual((await pass(MINUTE)).tries, []);
});

test("a search that has begun is ended, so that nothing is left unsaid", async () => {
  const titles = numbered(40);
  titles[19] = "Refused 1";
  titles[20] = "Refused 2";
  for (const title of titles) add(title, 5 * DAY);
  const { tries, refused } = await pass();
  assert.deepEqual(refused, ["Refused 1", "Refused 2"]);
  assert.equal(tries.length, 13, "three more than usual");
  assert.equal((await pass(MINUTE)).accepted.length, 27, "all the others");
});

test("one pass says what it found, and the next ones that it remains", async () => {
  add("Refused", 5 * DAY);
  add("TP1", 5 * DAY);
  const first = await pass();
  assert.deepEqual(first.tries, [["Refused", "TP1"], ["Refused"], ["TP1"]]);
  assert.equal(first.sent, 1);
  assert.equal(first.held, null, "nothing else waits");
  assert.deepEqual(first.refused, ["Refused"]);
  assert.equal(first.news.length, 1);
  assert.equal(first.news[0]?.problem.code, "messageRefused");
  assert.equal(first.news[0]?.problem.detail, "discord 400");

  const next = await pass(MINUTE);
  assert.deepEqual(next.tries, []);
  assert.deepEqual([next.refused, next.news], [["Refused"], []]);

  // Over: nobody has to be told about it any more.
  const last = await pass(6 * DAY);
  assert.deepEqual([last.tries, last.refused], [[], []]);
});

test("a real change of the deadline gives it another try", async () => {
  // Alone each time: the first refusal says it all.
  const event = add("Refused", 6 * DAY);
  const tries = async () => (await pass(HOUR)).tries.length;
  assert.equal(await tries(), 1);
  assert.equal(await tries(), 0);
  event.description = "another text, which no reminder gives";
  event.modified = new Date(now);
  assert.equal(await tries(), 0, "the message would be the same");
  add("TP1", 20 * DAY);
  assert.deepEqual((await pass(HOUR)).tries, [["TP1"]], "news of another one");
  event.start = new Date(event.start.getTime() + HOUR);
  assert.equal(await tries(), 1, "another date");
  assert.equal(await tries(), 0);
  event.start = new Date(event.start.getTime() + HOUR);
  assert.equal(await tries(), 1, "and another one");
  assert.equal(await tries(), 0);
  event.summary = "Refused again";
  assert.equal(await tries(), 1, "another title, still refused");
  assert.equal(await tries(), 0);
  event.summary = "TP2";
  assert.deepEqual((await pass(HOUR)).accepted, ["TP2"]);
  assert.deepEqual(await aside(), []);
  // Back to what was refused, after something else was accepted.
  const start = event.start.getTime();
  for (const [title, later] of [
    ["Refused", 1],
    ["TP2", 2],
    ["Refused", 1],
  ] as const) {
    event.summary = title;
    event.start = new Date(start + later * HOUR);
    assert.equal(await tries(), 1, `${title}, ${later} hours later`);
    assert.equal(await tries(), 0);
  }
});

test("without alerts, the news of others relaunches nothing", async () => {
  const settings = { changes: false };
  add("Refused", 5 * DAY);
  assert.equal((await pass(0, settings)).tries.length, 1);
  for (let count = 0; count < 3; count++) {
    add("TP", 20 * DAY);
    assert.deepEqual((await pass(HOUR, settings)).tries, []);
  }
});

test("a service that refuses everything gets a few tries, then none", async () => {
  picky.refuses = () => true;
  const titles = numbered(30);
  for (const title of titles) add(title, 5 * DAY);
  let tries = 0;
  // 150 minutes: close together while it is tried, then far apart.
  const paces = [...Array(8).fill(5), ...Array(5).fill(22)];
  for (const minutes of paces) {
    const report = await pass(minutes * MINUTE);
    assert.ok(report.tries.length <= MOST_TRIES, `${report.tries.length}`);
    assert.equal(report.sent, 0);
    tries += report.tries.length;
  }
  assert.ok(tries < 100, `${tries}`);
  assert.deepEqual((await pass(5 * MINUTE)).tries, [], "left alone");
  assert.deepEqual((await aside()).sort(), [...titles].sort());
  const noted = await withDates(setting, ({ store, id }) => [
    store.deliveries.told("picky", id).size,
    store.deliveries.state("picky")?.sentAt,
  ]);
  assert.deepEqual(noted, [0, null], "nothing is noted as sent");

  // Repaired by the user, who set it up or tried it again.
  picky.refuses = () => false;
  assert.deepEqual((await pass(5 * MINUTE)).tries, []);
  await forgetFailures();
  const { accepted, refused } = await pass();
  assert.deepEqual(accepted.sort(), titles.sort());
  assert.deepEqual(refused, []);
});

test("a pause is kept between two messages, even after a refusal", async () => {
  picky.pauseMs = 60;
  add("TP1", 5 * DAY);
  add("Refused", 5 * DAY);
  add("TP2", 5 * DAY);
  const { tries, times } = await pass();
  assert.deepEqual(tries, [
    ["TP1", "Refused", "TP2"],
    ["TP1", "Refused"],
    ["TP1"],
    ["Refused"],
    ["TP2"],
  ]);
  for (const [index, at] of times.slice(1).entries()) {
    assert.ok(at - (times[index] ?? 0) >= 55, `${times}`);
  }
});

test("a failure during the search is a failure, and loses nothing", async () => {
  add("Refused", 5 * DAY);
  add("TP1", 5 * DAY);
  let count = 0;
  picky.act = () => {
    if (++count === 2) throw new Problem("serviceFailed", "discord 500");
  };
  const first = await pass();
  assert.equal(first.held?.problem?.code, "serviceFailed");
  assert.deepEqual([first.accepted, first.refused], [[], []]);
  const next = await pass(MINUTE);
  assert.deepEqual([next.accepted, next.refused], [["TP1"], ["Refused"]]);
  assert.equal(next.held, null);
});

test("asked to stop during the search, it stops, and ends it later", async () => {
  for (const title of ["Refused", ...numbered(9)]) add(title, 5 * DAY);
  const stop = new AbortController();
  picky.act = () => stop.abort();
  await passOf(setting, [picky], {}, { signal: stop.signal });
  assert.equal(picky.take().tries.length, 1);
  picky.act = () => {};
  const { accepted, refused } = await pass();
  assert.deepEqual(accepted.sort(), numbered(9));
  assert.deepEqual(refused, ["Refused"]);
});

test("stopped at once at any moment, nothing is lost", async () => {
  const titles = ["TP1", "TP2", "Refused", "TP3"];
  let isWhole = false;
  // One more try each time, until the pass has time to end.
  for (let last = 1; !isWhole; last++) {
    assert.ok(last <= 10, "it never ends");
    rmSync(setting.file, { force: true });
    moodle.events.length = 0;
    for (const title of titles) add(title, 5 * DAY);
    const log = join(folder, `log-${last}`);
    const script = join(import.meta.dirname, "picky-sender.ts");
    const args = [script, setting.file, setting.calendarUrl, `${now}`, log];
    const [code] = await once(
      spawn(process.execPath, [...args, `${last}`], { stdio: "ignore" }),
      "close",
    );
    isWhole = code === 0;
    const before = existsSync(log) ? readFileSync(log, "utf8") : "";
    const { accepted } = await pass(2 * MINUTE);
    assert.deepEqual(
      [...before.split("\n").filter(Boolean), ...accepted].sort(),
      ["TP1", "TP2", "TP3"],
      `stopped at try ${last}`,
    );
    assert.deepEqual(await aside(), ["Refused"]);
    assert.deepEqual((await pass(MINUTE)).tries, []);
  }
});

test("signing out erases it, even while a message is refused", async () => {
  add("Refused", 5 * DAY);
  await pass();
  assert.deepEqual(await aside(), ["Refused"]);
  await Store.erase(setting.file);
  assert.equal(rowsKept(), 0);
  picky.act = () => Store.erase(setting.file);
  assert.equal((await pass()).tries.length, 1);
  assert.equal(rowsKept(), 0, "nothing comes back");
});

function rowsKept(): unknown {
  const db = new DatabaseSync(setting.file);
  const { count } =
    db.prepare("SELECT count(*) count FROM refused").get() ?? {};
  db.close();
  return count;
}

test("a destination that is removed forgets what it refused", async () => {
  add("Refused", 5 * DAY);
  await pass();
  await withDates(setting, ({ store }) => store.deliveries.forget("picky"));
  picky.refuses = () => false;
  assert.deepEqual((await pass(MINUTE)).accepted, ["Refused"]);
});
