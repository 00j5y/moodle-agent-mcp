import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Destination } from "../src/destinations.ts";
import { pending } from "../src/engine.ts";
import { Problem } from "../src/problem.ts";
import { asText } from "../src/reminder-message.ts";
import type { ReminderSettings } from "../src/reminder-settings.ts";
import { Store } from "../src/store.ts";
import type { FakeEvent } from "./fake-moodle/data.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import {
  DAY,
  HOUR,
  Inbox,
  MINUTE,
  pass as passOf,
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

/**
 * Passes at a regular pace, and says when something left, and what. Around
 * each time in `dues`, there is also one pass a minute before, one at that
 * time, and one a minute after: the pace can be slow, and nothing leaves
 * early, late or twice unseen.
 */
async function watch(
  everyMs: number,
  forMs: number,
  dues: number[] = [],
  settings: Partial<ReminderSettings> = {},
): Promise<[string, string[]][]> {
  const start = now;
  const times = new Set(
    dues.flatMap((due) => [due - MINUTE, due, due + MINUTE]),
  );
  for (let after = everyMs; after <= forMs; after += everyMs) {
    times.add(start + after);
  }
  const seen: [string, string[]][] = [];
  for (const time of [...times].sort((a, b) => a - b)) {
    const messages = await pass(time - now, settings);
    const when = new Date(now).toISOString().slice(5, 16);
    seen.push(...messages.map((items): [string, string[]] => [when, items]));
  }
  assert.equal(now, start + forMs, "to the end, and no further");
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

test("two engines at once send each reminder once", async () => {
  add("TP1", 7 * DAY);
  inbox.act = () => sleep(100);
  const other = new Inbox();
  const reports = await Promise.all([
    passOf(setting, [inbox]),
    passOf(setting, [other]),
  ]);
  assert.deepEqual([...inbox.take(), ...other.take()], [["TP1: In 7 days"]]);
  assert.deepEqual(reports.map(([report]) => report?.sent).sort(), [0, 1]);
  assert.deepEqual(await pass(HOUR), []);
});

test("one that fails, then hangs, does not hold the others back", async () => {
  add("TP1", 7 * DAY);
  const failing = new Inbox("failing");
  const hanging = new Inbox("hanging");
  failing.act = () => Promise.reject(new Error("secret of the service"));
  let othersWaited: boolean | undefined;
  hanging.act = (signal) => {
    signal.addEventListener("abort", () => {
      othersWaited = inbox.messages.length === 0;
    });
    return new Promise(() => {});
  };
  const all = [failing, hanging, inbox];
  const reports = await passOf(setting, all, {}, { sendTimeoutMs: 50 });
  assert.deepEqual(inbox.take(), [["TP1: In 7 days"]]);
  assert.deepEqual(
    reports.map(({ name, sent, problem }) => [name, sent, problem?.code]),
    [
      ["failing", 0, "sendFailed"],
      ["hanging", 0, "sendTimeout"],
      ["inbox", 1, undefined],
    ],
  );
  assert.equal(reports[1]?.problem?.detail, "hanging", "it can be named");
  assert.equal(othersWaited, false, "told to stop, long after the others");
  assert.ok(!readFileSync(setting.file).includes("secret of the service"));
  // Repaired, both catch up. The third one has nothing more to say.
  failing.act = () => {};
  hanging.act = () => {};
  now += MINUTE;
  await passOf(setting, all);
  assert.deepEqual(failing.take(), [["TP1: In 7 days"]]);
  assert.deepEqual(hanging.take(), [["TP1: In 7 days"]]);
  assert.deepEqual(inbox.take(), []);
});

test("one that breaks the engine lets the others note what they sent", async () => {
  add("TP1", 7 * DAY);
  add("Quiz", 7 * DAY);
  const broken: Destination = {
    name: "broken",
    fits: () => {
      throw new Error("a mistake in our code");
    },
    send: () => Promise.reject(new Error("nothing should leave")),
  };
  inbox.act = () => sleep(100);
  await assert.rejects(passOf(setting, [broken, inbox]), /a mistake/);
  // Already there: nobody is still sending with a closed file.
  assert.deepEqual(inbox.take(), [["TP1: In 7 days", "Quiz: In 7 days"]]);
  assert.deepEqual(await pass(HOUR), [], "noted, so not sent twice");
});

/** What `status` says of the destination. */
function told(): Promise<string> {
  return withDates(setting, ({ store, present }) =>
    present.destination("inbox", store.deliveries.state("inbox")),
  );
}

/** Notes when each try happens, in minutes from now. */
function failWith(problem: Problem): number[] {
  const start = now;
  const tries: number[] = [];
  inbox.act = () => {
    tries.push((now - start) / MINUTE);
    throw problem;
  };
  return tries;
}

test("a failure is tried again less and less, then only for something new", async () => {
  add("TP1", 7 * DAY);
  const tries = failWith(new Problem("sendFailed"));
  await pass();
  await pass(MINUTE);
  const next = [6, 21, 81, 321, 801, 1521];
  const dues = next.map((minutes) => NOON + minutes * MINUTE);
  await watch(3 * HOUR, 30 * HOUR, dues);
  assert.deepEqual(tries, [0, 1, ...next]);
  assert.match(
    await told(),
    /^inbox: nothing sent yet\. .* No other try until .*\. Failures in a row: 8\. It could not be sent\. Once it is repaired, .*destination test inbox, then .*remind\.$/,
  );

  add("Quiz", 20 * DAY);
  await pass(HOUR);
  assert.equal(tries.length, 9);
  const soon = await told();
  assert.match(soon, / Next try from .*Failures in a row: 1\. /);
  assert.doesNotMatch(soon, /Once it is repaired/, "it goes on by itself");
  inbox.act = () => {};
  assert.deepEqual(await pass(MINUTE), [
    ["TP1: In 6 days", "Quiz: New in the calendar, in 20 days"],
  ]);
  assert.match(
    await told(),
    /^inbox: last sent on [^.]*\. Reminders last [^.]*\.$/,
  );
});

test("a service that asks to wait is left alone, even for something new", async () => {
  add("TP1", 7 * DAY);
  const tries = failWith(
    new Problem("destinationBusy", "discord 429", 90 * MINUTE),
  );
  await pass();
  assert.match(
    await told(),
    / Next try from .* at 15:30\..* Discord \(429\) received too many/,
  );
  await pass(10 * MINUTE);
  add("Quiz", 20 * DAY);
  now += 79 * MINUTE;
  const [report] = await passOf(setting, [inbox]);
  assert.equal(report?.held?.problem?.code, "destinationBusy");
  assert.equal(report.held.nextTry, now + MINUTE);
  assert.deepEqual(tries, [0]);
  await pass(MINUTE);
  assert.deepEqual(tries, [0, 90]);

  // Asked to wait for years, it is tried again the next day.
  failWith(new Problem("destinationBusy", "discord 429", 9000 * DAY));
  await pass(90 * MINUTE);
  inbox.act = () => {};
  assert.deepEqual(await pass(DAY - MINUTE), []);
  assert.equal((await pass(MINUTE)).length, 1);
});

test("a wait does not last when the clock of the computer goes back", async () => {
  add("TP1", 7 * DAY);
  failWith(new Problem("destinationBusy", "slack 429", HOUR));
  await pass();
  inbox.act = () => {};
  assert.deepEqual(await pass(-MINUTE), []);
  add("Quiz", 7 * DAY);
  assert.equal((await pass(-3 * HOUR)).length, 1);
});

test("a refusal is not tried again before there is something new", async () => {
  for (const code of [
    "destinationNotSet",
    "destinationRefused",
    "recipientRefused",
    "templateRefused",
  ] as const) {
    now += HOUR;
    add(code, 7 * DAY);
    const tries = failWith(new Problem(code, "telegram 403"));
    await pass();
    await watch(3 * HOUR, 6 * HOUR);
    assert.deepEqual(tries, [0], code);
    const said = await told();
    assert.match(said, / No other try until .*Failures in a row: 1\./);
    assert.doesNotMatch(said, /Once it is repaired/, "how is already told");
  }
  now += HOUR;
  add("Quiz", 7 * DAY);
  inbox.act = () => {};
  assert.equal((await pass()).flat().length, 5);

  // Set up again, it is tried at once.
  now += HOUR;
  add("Exam", 7 * DAY);
  failWith(new Problem("destinationRefused", "telegram 401"));
  await pass();
  inbox.act = () => {};
  assert.deepEqual(await pass(HOUR), []);
  await withDates(setting, ({ store }) =>
    store.deliveries.forgetFailures("inbox"),
  );
  assert.equal((await pass()).length, 1);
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

test("another try has the same identifier, another message does not", async () => {
  add("TP1", 7 * DAY);
  const ids: string[] = [];
  const picky: Destination = {
    name: "picky",
    send: async ({ id }) => {
      ids.push(id);
      if (ids.length < 3) throw new Problem("serviceFailed", "openbot 503");
    },
  };
  for (let at = 0; at < 3; at++) {
    await passOf(setting, [picky]);
    now += HOUR;
  }
  add("Quiz", 7 * DAY);
  await passOf(setting, [picky]);
  assert.equal(ids.length, 4);
  assert.match(ids[0] ?? "", /^[0-9a-f]{64}$/);
  assert.equal(new Set(ids.slice(0, 3)).size, 1);
  assert.notEqual(ids[3], ids[0]);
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
  assert.deepEqual(await watch(3 * HOUR, DAY, dues, settings), [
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

test("stopped before noting what it sent, it sends it again once", async () => {
  add("TP1", 7 * DAY);
  const sent = join(folder, "sent");
  const { file, calendarUrl } = setting;
  const script = join(import.meta.dirname, "sender.ts");
  const args = [script, file, calendarUrl, `${now}`, sent];
  const [code] = await once(
    spawn(process.execPath, args, { stdio: "ignore" }),
    "close",
  );
  assert.notEqual(code, 0);
  assert.equal(readFileSync(sent, "utf8"), "sent\n");
  // It could still be sending, for all we know.
  assert.deepEqual(await pass(MINUTE), []);
  // Twice is better than never.
  assert.deepEqual(await pass(MINUTE), [["TP1: In 7 days"]]);
  assert.deepEqual(await pass(MINUTE), []);
});

test("a process that is late does not free what the next one booked", async () => {
  for (const hasFailed of [false, true]) {
    rmSync(setting.file, { force: true });
    moodle.events.length = 0;
    add("TP1", 7 * DAY);
    add("TP2", 7 * DAY + 3 * MINUTE);
    const late = await held();
    now += 2 * MINUTE;
    const next = await held();
    await late.end(hasFailed);
    // Something new is due, but the next one is still sending.
    assert.deepEqual(await pass(MINUTE), [], `${hasFailed}`);
    assert.deepEqual(await next.end(), [
      ["TP1: In 7 days"],
      ["TP2: In 7 days"],
    ]);
  }
});

/** A pass whose first message is leaving, until the test ends it. */
async function held() {
  const slow = new Inbox();
  let over: Promise<unknown> = Promise.resolve();
  const leave = await new Promise<(hasFailed: boolean) => void>(
    (begun, nothingLeaves) => {
      slow.act = () =>
        new Promise((resolve, reject) => {
          slow.act = () => {};
          begun((hasFailed) => (hasFailed ? reject(new Error()) : resolve()));
        });
      over = passOf(setting, [slow]);
      over.then(nothingLeaves, nothingLeaves);
    },
  );
  return {
    async end(hasFailed = false) {
      leave(hasFailed);
      await over;
      return slow.take();
    },
  };
}

test("a clock set back does not hold a reminder until it catches up", async () => {
  add("TP1", 5 * DAY);
  inbox.act = () => Promise.reject(new Error("broken"));
  await pass();
  inbox.act = () => {};
  assert.deepEqual(await pass(-2 * HOUR), [["TP1: In 5 days"]], "a failure");

  now += DAY;
  add("TP2", 5 * DAY);
  const slow = await held();
  assert.deepEqual(
    await pass(-2 * HOUR),
    [["TP2: New in the calendar, in 5 days"]],
    "a booking",
  );
  await slow.end();
});

test("a busy file delays a reminder, without losing or doubling it", async () => {
  add("TP1", 7 * DAY + HOUR);
  await pass();
  const other = new DatabaseSync(setting.file);
  setting.waitMs = 20;
  now += HOUR;

  // Held before sending: nothing leaves, and the next pass does it.
  other.exec("BEGIN IMMEDIATE");
  await assert.rejects(pass(), isBusy);
  assert.deepEqual(inbox.take(), []);
  other.exec("COMMIT");

  // Held just after: it is noted as soon as possible, and not sent again.
  inbox.act = () => {
    other.exec("BEGIN IMMEDIATE");
    setTimeout(() => other.exec("COMMIT"), 400);
  };
  assert.deepEqual(await pass(), [["TP1: In 7 days"]]);
  inbox.act = () => {};
  assert.deepEqual(await pass(HOUR), []);

  // A failure is noted in the same way: it is tried again in due time.
  inbox.act = () => {
    other.exec("BEGIN IMMEDIATE");
    setTimeout(() => other.exec("COMMIT"), 400);
    throw new Problem("sendFailed");
  };
  assert.deepEqual(await pass(5 * DAY), []);
  inbox.act = () => {};
  assert.deepEqual(await pass(MINUTE / 2), []);
  assert.deepEqual(await pass(MINUTE / 2), [["TP1: In 47 hours"]]);
  other.close();
});

test("asked to stop, it ends what it has begun and starts nothing", async () => {
  for (let index = 1; index <= 45; index++) add(`TP${index}`, 5 * DAY);
  const stop = new AbortController();
  inbox.act = () => stop.abort();
  const { signal } = stop;
  const [report] = await passOf(setting, [inbox], {}, { signal });
  assert.equal(report?.sent, 1);
  const first = inbox.take().flat();
  const rest = (await pass(MINUTE)).flat();
  assert.equal(new Set([...first, ...rest]).size, 45);
  assert.equal(first.length + rest.length, 45);
});

test("signing out while a message leaves brings nothing back", async () => {
  add("TP1", 7 * DAY);
  inbox.act = () => Store.erase(setting.file);
  assert.deepEqual(await pass(), [["TP1: In 7 days"]]);
  const db = new DatabaseSync(setting.file);
  for (const table of [
    "calendar",
    "event",
    "told",
    "done",
    "destination",
    "refused",
  ]) {
    const { count } =
      db.prepare(`SELECT count(*) count FROM ${table}`).get() ?? {};
    assert.equal(count, 0, table);
  }
  db.close();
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

function isBusy(error: unknown): boolean {
  return error instanceof Problem && error.code === "storeBusy";
}
