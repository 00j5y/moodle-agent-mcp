import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { CalendarLink } from "../src/calendar-link.ts";
import { TimeZone } from "../src/timezone.ts";
import { Home } from "./agent.ts";
import type { FakeEvent } from "./fake-moodle/data.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { connect } from "./fake-moodle/signed-in.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const zone = new TimeZone("Europe/Paris");
const count = (text: string, part: string) => text.split(part).length - 1;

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

async function bySession() {
  const connections = await connect(home, moodle, "session");
  const source = await connections.calendarLink();
  return (await source.read(zone)).events;
}

test("the session gives the dates as the export link does", async () => {
  add("Devoir <1> & suite", at(3), { description: "À rendre", courseId: 2 });
  add("Contrôle", at(5, 8), { minutes: 90 });
  add("Stage", at(6, 10), { minutes: 3 * 24 * 60 + 60 });
  add("Commencé", at(0, 0), { minutes: 3 * 24 * 60 + 30 });
  add("Loin", at(200));

  const pages = await bySession();
  const link = await new CalendarLink(moodle.calendarUrl).read(zone);
  const brief = (events: typeof pages) =>
    events
      .map(({ uid, title, start, end }) => ({ uid, title, start, end }))
      .sort((a, b) => a.uid.localeCompare(b.uid));
  assert.deepEqual(
    brief(pages).filter(({ title }) => title !== "Loin"),
    brief(link.events),
  );
  assert.equal(pages.length, 5, "the pages go further than the export");
  assert.equal(
    pages.find(({ uid }) => uid.startsWith("1@"))?.course,
    moodle.courses[0]?.fullName,
  );
});

test("more dates than one page shows are all read", async () => {
  for (let i = 0; i < 25; i += 1) add(`Proche ${i}`, at(1 + i));
  for (let i = 0; i < 14; i += 1) add(`Même heure ${i}`, at(40));
  add("Après", at(41));
  const events = await bySession();
  assert.equal(events.length, 40);
  assert.ok(moodle.requests.every(({ method }) => method === "GET"));
});

test("only the two calendar pages are asked, with no secret kept", async () => {
  add("Devoir", at(3));
  await bySession();
  const paths = new Set(moodle.requests.map(({ path }) => path));
  assert.deepEqual([...paths], ["/moodle/calendar/view.php"]);
});

test("a page that is not a calendar is not an empty one", async () => {
  const connections = await connect(home, moodle, "session");
  const source = await connections.calendarLink();
  const body = "<h1>New look</h1><a href='/moodle/login/logout.php'>Out</a>";
  moodle.addFault({ path: "/moodle/calendar/", status: 200, body });
  await assert.rejects(source.read(zone), { code: "pageUnknown" });
});

test("new, moved and removed dates are told once, without a link", async () => {
  await home.run(["settings", "destinations", "terminal"]);
  add("Devoir", at(20));
  add("Exposé", at(25));
  await connect(home, moodle, "session");
  assert.equal(count(await home.run(["remind"]), "Devoir"), 0);

  /** As if the last reading was old enough for another one. */
  const later = () => {
    const db = new DatabaseSync(home.file("calendar.db"));
    db.exec(`UPDATE calendar SET attempted_at = attempted_at - ${HOUR}`);
    db.close();
    return home.run(["remind"]);
  };
  const [first, second] = moodle.events;
  assert.ok(first && second);
  first.start = at(22);
  moodle.events.splice(1, 1);
  add("Nouveau", at(30), { id: 3 });
  const told = await later();
  for (const title of ["Devoir", "Exposé", "Nouveau"]) {
    assert.equal(count(told, title), 1, told);
  }
  assert.match(await later(), /^Nothing to send/);
});
