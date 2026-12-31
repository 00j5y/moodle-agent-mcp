import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { TimeZone } from "../src/timezone.ts";
import { Home } from "./agent.ts";
import type { FakeEvent } from "./fake-moodle/data.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { connect } from "./fake-moodle/signed-in.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const zone = new TimeZone("Europe/Paris");

let home: Home;
let moodle: FakeMoodle;

beforeEach(async () => {
  home = new Home();
  moodle = await startFakeMoodle();
  moodle.events.length = 0;
});

afterEach(async () => {
  await moodle.close();
  home.remove();
});

/** A whole minute, as Moodle shows it, so long from the start of this day. */
const at = (days: number, hours = 12) =>
  new Date(Math.floor(Date.now() / DAY) * DAY + days * DAY + hours * HOUR);

function add(
  summary: string,
  start: Date,
  more: Partial<FakeEvent> = {},
): void {
  moodle.events.push({
    id: Math.max(0, ...moodle.events.map(({ id }) => id)) + 1,
    summary,
    description: "",
    start,
    modified: new Date(),
    ...more,
  });
}

const reading = async () => {
  const connections = await connect(home, moodle, "session");
  return (await connections.calendarLink()).read(zone);
};

async function assertAllRead(atMost: number) {
  const before = moodle.requests.length;
  const { events, unreadable } = await reading();
  assert.equal(unreadable, 0);
  assert.deepEqual(
    events.map(({ title }) => title).sort(),
    moodle.events.map(({ summary }) => summary).sort(),
  );
  const asked = moodle.requests
    .slice(before)
    .filter(({ path }) => path.endsWith("/calendar/view.php")).length;
  assert.ok(asked > 0 && asked <= atMost, `${asked} requests`);
}

test("a long date under way does not stop the reading", async () => {
  add("Stage", at(1, 8), { minutes: 10 * 24 * 60 });
  add("Devoir", at(3));
  await assertAllRead(5);
});

test("long dates that take every place hide none of the others", async () => {
  for (let index = 1; index <= 12; index += 1) {
    add(`Projet ${index}`, at(-1, 8), { minutes: 30 * 24 * 60 });
  }
  add("Devoir", at(5));
  add("Examen", at(45, 9), { minutes: 120 });
  add("Loin", at(200));
  await assertAllRead(25);
});

for (const limit of [1, 3]) {
  test(`no date is lost when the account shows ${limit} at once`, async () => {
    moodle.upcomingLimit = limit;
    for (const name of ["Un", "Deux", "Trois", "Quatre"]) add(name, at(3, 22));
    add("Plus tard", at(9));
    await assertAllRead(8 + limit);
  });
}

test("a day that cannot be read is reported, and the others stay", async () => {
  moodle.upcomingLimit = 2;
  for (const name of ["Un", "Deux", "Trois"]) {
    add(name, at(-1, 8), { minutes: 30 * 24 * 60 });
  }
  add("Devoir", at(5));
  // Its month lists it, and the page of its day does not show it.
  add("Perdu", at(40));
  moodle.hiddenFromDays = 5;
  const { events, unreadable } = await reading();
  assert.equal(unreadable, 1);
  assert.equal(events.length, 4);
});
