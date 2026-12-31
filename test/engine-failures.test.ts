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
import { Problem } from "../src/problem.ts";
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
  passTimes,
  type Setting,
  withDates,
} from "./reminders.ts";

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

/** What one pass sends, `inMs` later. */
async function pass(
  inMs = 0,
  settings: Partial<ReminderSettings> = {},
): Promise<string[][]> {
  now += inMs;
  await passOf(setting, [inbox], settings);
  return inbox.take();
}

/** Passes as `passTimes` says. What leaves is not looked at. */
async function wait(
  everyMs: number,
  forMs: number,
  dues: number[] = [],
): Promise<void> {
  for (const time of passTimes(now, everyMs, forMs, dues)) {
    await pass(time - now);
  }
}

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
  await wait(3 * HOUR, 30 * HOUR, dues);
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
    await wait(3 * HOUR, 6 * HOUR);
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

function isBusy(error: unknown): boolean {
  return error instanceof Problem && error.code === "storeBusy";
}
