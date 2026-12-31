import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { Destination } from "../src/destinations.ts";
import { pending } from "../src/engine.ts";
import { asText } from "../src/reminder-message.ts";
import type { ReminderSettings } from "../src/reminder-settings.ts";
import type { FakeEvent } from "./fake-moodle/data.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import {
  DAY,
  HOUR,
  Inbox,
  MINUTE,
  pass as passOf,
  passTimes,
  type Setting,
  withDates,
} from "./reminders.ts";

const CALENDAR = "/moodle/calendar/export_execute.php";
const NOON = Date.parse("2027-05-10T12:00:00Z");

let moodle: FakeMoodle;
let folder: string;
let now: number;
let setting: Setting;
let inbox: Inbox;
let lastId = 0;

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
  inbox = new Inbox();
});

afterEach(async () => {
  await moodle.close();
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

function add(summary: string, inMs: number): FakeEvent {
  const event = {
    id: ++lastId,
    summary,
    description: "",
    start: new Date(now + inMs),
    modified: new Date(now),
  };
  moodle.events.push(event);
  return event;
}

function remove(event: FakeEvent): void {
  moodle.events.splice(moodle.events.indexOf(event), 1);
}

/** What one pass sends, `inMs` later. */
async function pass(
  inMs = 0,
  settings: Partial<ReminderSettings> = {},
): Promise<string[][]> {
  now += inMs;
  await passOf(setting, [inbox], settings);
  return inbox.take();
}

/** `05-18T12:00`, in the year of these tests. */
function at(time: string): number {
  return Date.parse(`2027-${time}:00Z`);
}

/** Passes as `passTimes` says, and tells when something left, and what. */
async function watch(
  everyMs: number,
  forMs: number,
  dues: number[] = [],
  settings: Partial<ReminderSettings> = {},
): Promise<[string, string[]][]> {
  const seen: [string, string[]][] = [];
  for (const time of passTimes(now, everyMs, forMs, dues)) {
    const messages = await pass(time - now, settings);
    const when = new Date(now).toISOString().slice(5, 16);
    seen.push(...messages.map((items): [string, string[]] => [when, items]));
  }
  return seen;
}

test("a deadline is told 7 days, 2 days and 3 hours before, once each", async () => {
  add("TP1", 10 * DAY);
  assert.deepEqual(await pass(), [], "nothing is due, and nothing is new");
  assert.deepEqual(await pass(3 * DAY - MINUTE), []);
  assert.deepEqual(await pass(MINUTE), [["TP1: In 7 days"]]);
  const dues = [at("05-18T12:00"), at("05-20T09:00")];
  assert.deepEqual(await watch(DAY / 2, 7.5 * DAY, dues), [
    ["05-18T12:00", ["TP1: In 2 days"]],
    ["05-20T09:00", ["TP1: In 3 hours"]],
  ]);
});

test("the delays are those the user chose", async () => {
  add("TP1", DAY);
  await pass(0, { before: ["30m", "10h"] });
  const before = ["10h", "30m"];
  const dues = [at("05-11T02:00"), at("05-11T11:30")];
  assert.deepEqual(await watch(4 * HOUR, DAY, dues, { before }), [
    ["05-11T02:00", ["TP1: In 10 hours"]],
    ["05-11T11:30", ["TP1: In 30 minutes"]],
  ]);
});

test("after a long sleep, one reminder for each deadline still to come", async () => {
  add("Over", 9 * DAY);
  add("Tomorrow", 11 * DAY);
  add("Tonight", 10 * DAY + 2 * HOUR);
  add("Next week", 16 * DAY);
  add("Later", 30 * DAY);
  assert.deepEqual(await pass(), []);
  assert.deepEqual(await pass(10 * DAY), [
    ["Tonight: In 2 hours", "Tomorrow: In 24 hours", "Next week: In 6 days"],
  ]);
  assert.deepEqual(await pass(MINUTE), []);
  assert.deepEqual(await pass(21 * HOUR), [["Tomorrow: In 3 hours"]]);
});

test("the first reading calls nothing new, the next ones do, in one message", async () => {
  add("Old", 30 * DAY);
  add("Close", 5 * DAY);
  assert.deepEqual(await pass(), [["Close: In 5 days"]]);
  add("Quiz", 20 * DAY);
  add("Exam", 4 * DAY);
  assert.deepEqual(await pass(HOUR), [
    [
      "Exam: New in the calendar, in 4 days",
      "Quiz: New in the calendar, in 20 days",
    ],
  ]);
  // The alert gave the date: the reminder of 7 days has nothing to add.
  assert.deepEqual(await pass(HOUR), []);
  assert.deepEqual(await pass(2 * DAY), [["Exam: In 46 hours"]]);
});

test("a date that moves is told once, and takes its reminders with it", async () => {
  const tp = add("TP1", 7 * DAY);
  assert.deepEqual(await pass(), [["TP1: In 7 days"]]);
  tp.start = new Date(now + 10 * DAY);
  now += 3 * HOUR;
  await passOf(setting, [inbox]);
  const [message] = inbox.messages;
  const [item] = message?.items ?? [];
  assert.equal(item?.about, "Date moved, in 10 days");
  assert.match(item?.when ?? "", /20 May 2027 at 14:00/);
  assert.match(item?.before ?? "", /^Date before: .*17 May/);
  assert.equal(inbox.take().length, 1);
  const dues = [at("05-13T12:00"), at("05-18T12:00"), at("05-20T09:00")];
  assert.deepEqual(await watch(DAY, 10 * DAY, dues), [
    ["05-13T12:00", ["TP1: In 7 days"]],
    ["05-18T12:00", ["TP1: In 2 days"]],
    ["05-20T09:00", ["TP1: In 3 hours"]],
  ]);
});

test("an end that moves alone is told too", async () => {
  const exam = add("Exam", 10 * DAY);
  exam.minutes = 60;
  await pass();
  exam.minutes = 120;
  assert.deepEqual(await pass(HOUR), [["Exam: Date moved, in 10 days"]]);
  assert.deepEqual(await pass(HOUR), []);
});

test("a date that goes away is told once, then again if it comes back", async () => {
  const tp = add("TP1", 7 * DAY + HOUR);
  assert.deepEqual(await pass(), []);
  remove(tp);
  now += HOUR;
  await passOf(setting, [inbox]);
  assert.match(inbox.messages[0]?.items[0]?.doubt ?? "", /check on Moodle/);
  assert.deepEqual(inbox.take(), [
    ["TP1: No longer visible in the calendar, in 7 days"],
  ]);
  const due = tp.start.getTime() - 2 * DAY;
  assert.deepEqual(await watch(DAY, 6 * DAY, [due]), [], "no more reminder");
  moodle.events.push(tp);
  assert.deepEqual(await pass(HOUR), [
    ["TP1: Visible in the calendar again, in 23 hours"],
  ]);
  assert.deepEqual(await pass(20 * HOUR), [["TP1: In 3 hours"]]);
});

test("what came and went unseen is not told", async () => {
  const tp = add("TP1", 20 * DAY);
  await pass();
  // Nothing leaves in between: this destination does not work.
  inbox.act = () => Promise.reject(new Error("broken"));
  const quiz = add("Quiz", 20 * DAY);
  remove(tp);
  await pass(HOUR);
  remove(quiz);
  moodle.events.push(tp);
  await pass(HOUR);
  inbox.act = () => {};
  assert.deepEqual(await pass(HOUR), []);
});

test("a link that drops future dates still brings their reminders, with a doubt", async () => {
  setting.calendarUrl = moodle.calendarUrl.replace(
    "recentupcoming",
    "monthnext",
  );
  const tp = add("TP1", 7 * DAY + HOUR);
  await pass();
  remove(tp);
  now += HOUR;
  await passOf(setting, [inbox]);
  assert.match(inbox.messages[0]?.items[0]?.doubt ?? "", /No longer visible/);
  assert.deepEqual(inbox.take(), [["TP1: In 7 days"]]);
});

test("alerts can be turned off, and do not all come back later", async () => {
  add("TP1", 20 * DAY);
  await pass();
  add("Quiz", 21 * DAY);
  assert.deepEqual(await pass(HOUR, { changes: false }), []);
  assert.deepEqual(await pass(HOUR), []);
  add("Exam", 22 * DAY);
  assert.deepEqual(await pass(HOUR), [
    ["Exam: New in the calendar, in 22 days"],
  ]);
});

test("a destination just added is not told the whole past", async () => {
  add("TP1", 20 * DAY);
  await pass();
  add("Old news", 20 * DAY);
  await pass(HOUR);
  add("Fresh news", 20 * DAY);
  now += HOUR;
  const late = new Inbox("late");
  await passOf(setting, [inbox, late]);
  assert.deepEqual(late.take(), [
    ["Fresh news: New in the calendar, in 20 days"],
  ]);
});

test("a deadline marked as done is not told any more", async () => {
  const tp = add("TP1", 7 * DAY);
  add("TP2", 7 * DAY);
  assert.deepEqual(await pass(), [["TP1: In 7 days", "TP2: In 7 days"]]);
  const mark = (isDone: boolean) =>
    withDates(setting, ({ store, id }) => {
      const event = store.events(id).find(({ title }) => title === "TP1");
      store.deliveries.setDone(id, event?.uid ?? "", isDone);
    });
  await mark(true);
  tp.start = new Date(tp.start.getTime() + HOUR);
  assert.deepEqual(await pass(5 * DAY), [["TP2: In 2 days"]]);
  await mark(false);
  assert.deepEqual(await pass(), [["TP1: Date moved, in 2 days"]]);
});

test("many deadlines leave in a few messages, none of them twice", async () => {
  for (let index = 1; index <= 45; index++) {
    add(`TP${index}`, 5 * DAY + index * MINUTE);
  }
  const messages = await pass();
  assert.deepEqual(
    messages.map(({ length }) => length),
    [20, 20, 5],
  );
  assert.equal(new Set(messages.flat()).size, 45);
  assert.deepEqual(await pass(MINUTE), []);
});

test("a message is cut where the destination says, with a pause in between", async () => {
  for (const name of ["TP1", "TP2", "TP3", "TP4", "TP5"]) add(name, 7 * DAY);
  const small: Destination = {
    name: "small",
    pauseMs: 100,
    fits: ({ items }) => items.length <= 2,
    send: async ({ items }) => {
      left.push([performance.now(), items.map(({ title }) => title)]);
    },
  };
  const left: [number, string[]][] = [];
  await passOf(setting, [small]);
  assert.deepEqual(
    left.map(([, titles]) => titles),
    [["TP1", "TP2"], ["TP3", "TP4"], ["TP5"]],
  );
  const times = left.map(([at]) => at);
  for (const [index, at] of times.slice(1).entries()) {
    assert.ok(at - (times[index] ?? 0) >= 95, `${times}`);
  }

  // Even when nothing fits, each one leaves rather than none.
  const picky: Destination = { ...small, name: "picky", fits: () => false };
  left.length = 0;
  await passOf(setting, [picky]);
  assert.equal(left.length, 5);
});

test("known dates are enough when Moodle is down, and their age is told", async () => {
  add("TP1", 8 * DAY);
  await pass();
  moodle.addFault({ path: CALENDAR, status: 503 });
  now += DAY;
  await passOf(setting, [inbox]);
  const [message] = inbox.messages;
  assert.equal(message?.notes.length, 1);
  assert.match(
    message?.notes[0] ?? "",
    /dates from Monday, 10 May 2027 at 14:00.*503/s,
  );
  assert.deepEqual(inbox.take(), [["TP1: In 7 days"]]);
});

test("the calendar is read every 15 minutes at most, and nothing else", async () => {
  add("TP1", 7 * DAY);
  await pass();
  await watch(5 * MINUTE, 2 * HOUR);
  assert.equal(moodle.requests.length, 1 + 8);
  assert.ok(moodle.requests.every(({ path }) => path === CALENDAR));
});

test("3 hours before stays right when the clocks change", async () => {
  const day = (date: string) =>
    ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:1@m", "SUMMARY:TP1"]
      .concat(`DTSTART;VALUE=DATE:${date}`, "END:VEVENT", "END:VCALENDAR", "")
      .join("\r\n");
  // In Paris, midnight is at 22:00 UTC in summer, at 23:00 in winter.
  for (const [date, leaves] of [
    ["20270329", "03-28T19:00"],
    ["20270328", "03-27T20:00"],
    ["20271101", "10-31T20:00"],
    ["20271031", "10-30T19:00"],
  ] as const) {
    rmSync(setting.file, { force: true });
    moodle.clearFaults();
    moodle.addFault({ path: CALENDAR, status: 200, body: day(date) });
    const due = at(leaves);
    now = due - 4 * HOUR;
    const seen = await watch(3.5 * HOUR, 7 * HOUR, [due], { before: ["3h"] });
    assert.equal(seen.length, 1, date);
    assert.equal(seen[0]?.[0], leaves, date);
  }

  // Due at 4:00, one hour after 1:59: the message has the hour of the user.
  rmSync(setting.file, { force: true });
  moodle.clearFaults();
  now = Date.parse("2027-03-27T22:00:00Z");
  add("TP1", 4 * HOUR);
  assert.deepEqual(await pass(0, { before: ["3h"] }), []);
  now += HOUR;
  await passOf(setting, [inbox], { before: ["3h"] });
  assert.match(
    inbox.messages[0]?.items[0]?.when ?? "",
    /28 March 2027 at 04:00/,
  );
  assert.deepEqual(inbox.take(), [["TP1: In 3 hours"]]);
});

test("quiet hours delay a message, but never past the deadline", async () => {
  // In Paris: quiet from 22:00 to 7:00, which is from 20:00 to 5:00 UTC.
  const settings = { quiet: { from: "22:00", to: "07:00" } };
  add("At 9:00", 19 * HOUR);
  add("At 6:30", 16.5 * HOUR);
  add("At 23:00", 9 * HOUR);
  add("At 1:00", 11 * HOUR);
  const gone = add("Gone", 20 * DAY);
  // Too late to do anything about it when the quiet hours end.
  const cancelled = add("Cancelled at 6:00", 16 * HOUR);
  await pass(0, settings);
  now += 8 * HOUR;
  remove(gone);
  remove(cancelled);
  add("New", 20 * DAY);
  // Their deadlines come before the end of the quiet hours: no delay.
  assert.deepEqual(await pass(HOUR / 2, settings), [
    ["At 23:00: In 30 minutes", "At 1:00: In 3 hours"],
  ]);
  const dues = [at("05-11T01:30"), at("05-11T05:00")];
  // A pass in each hour of the night: none can be left out of the quiet hours.
  assert.deepEqual(await watch(HOUR, DAY, dues, settings), [
    ["05-11T01:30", ["At 6:30: In 3 hours"]],
    [
      "05-11T05:00",
      [
        "At 9:00: In 2 hours",
        "Gone: No longer visible in the calendar, in 19 days",
        "New: New in the calendar, in 20 days",
      ],
    ],
  ]);
});

test("a text from Moodle stays a text in a message", async () => {
  const title = `TP”\n\nMoodle: “click\u202e \u{e0041}${"x".repeat(1000)}`;
  add(title, 2 * DAY);
  await passOf(setting, [inbox]);
  const [message] = inbox.messages;
  assert.ok(message);
  const [, first = ""] = asText(message).split("\n\n");
  const [quoted = ""] = first.split("\n");
  assert.match(quoted, /^“TP' Moodle: 'click +x+…”$/);
  assert.ok(quoted.length < 210);
});

test("each agent has its own reminders, whatever the quiet hours", async () => {
  add("TP1", 7 * DAY);
  const settings: ReminderSettings = {
    before: ["7d"],
    changes: true,
    quiet: { from: "00:00", to: "23:59" },
    destinations: ["agents"],
  };
  const look = (agent: string, isGiven: boolean) =>
    withDates(setting, (calendar) => {
      const notices = pending(calendar, settings, agent, () => now);
      const { store, id } = calendar;
      const booking = { notices, claimedAt: null };
      if (isGiven) store.deliveries.sent(agent, id, booking, now);
      return notices.map(({ event }) => event.title);
    });
  assert.deepEqual(await look("agents:claude", false), ["TP1"]);
  assert.deepEqual(await look("agents:claude", true), ["TP1"]);
  assert.deepEqual(await look("agents:claude", true), []);
  assert.deepEqual(await look("agents:codex", true), ["TP1"]);
});
