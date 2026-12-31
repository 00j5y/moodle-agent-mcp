import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { messagesFor } from "../src/messages.ts";
import { Pace } from "../src/pace.ts";
import { Presentation } from "../src/presentation.ts";
import { updateCalendar } from "../src/reading.ts";
import { SessionDates } from "../src/session-dates.ts";
import { Store } from "../src/store.ts";
import { TimeZone } from "../src/timezone.ts";
import { Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { connect } from "./fake-moodle/signed-in.ts";

const DAY = 86_400_000;
const zone = new TimeZone("Europe/Paris");

let home: Home;
let moodle: FakeMoodle;

beforeEach(async () => {
  home = new Home();
  moodle = await startFakeMoodle();
  moodle.events.length = 0;
  moodle.upcomingLimit = 1;
});

afterEach(async () => {
  await moodle.close();
  home.remove();
});

/** One date a day, at noon. */
function addDays(count: number): void {
  const today = Math.floor(Date.now() / DAY) * DAY;
  for (let id = 1; id <= count; id += 1) {
    moodle.events.push({
      id,
      summary: `Devoir ${id}`,
      description: "",
      start: new Date(today + (id + 1) * DAY + DAY / 2),
      modified: new Date(),
    });
  }
}

const pages = () =>
  moodle.requests.filter(({ path }) => path.endsWith("/calendar/view.php"))
    .length;

/** Reads once, as any command does, and words the dates. */
async function answer(pauseMs?: number) {
  const connections = await connect(home, moodle, "session");
  const { session } = await connections.vault.read();
  assert.ok(session);
  const pace = new Pace(join(home.folder, "requests.db"), pauseMs);
  const link = new SessionDates(session, connections, pace);
  return Store.use(join(home.folder, "calendar.db"), async (store) => {
    const state = await updateCalendar(store, link, zone);
    const present = new Presentation(messagesFor("en"), zone, Date.now(), link);
    const events = store.events(link.id);
    const text = present.deadlines(state, events, 365);
    return { calendar: link.id, state, events, answer: JSON.parse(text) };
  });
}

test("at the limit of requests, the list is called incomplete, without a number", async () => {
  addDays(130);
  const { state, events, answer: said } = await answer(0);
  assert.ok(events.length < 130, `${events.length}`);
  assert.equal(state.incomplete, true);
  assert.equal(state.unreadable, 0);
  assert.match(said.incomplete, /^The list is incomplete/);
  assert.equal(said.leftOut, undefined);
});

test("a reading of many pages spaces the next one, and the answer says so", async () => {
  addDays(5);
  const { calendar, state, events, answer: said } = await answer();
  assert.equal(events.length, 5);
  assert.equal(state.incomplete, false);
  assert.equal(state.requests, pages());
  assert.ok(state.requests > 10, `${state.requests}`);
  const minutes = Math.ceil((state.requests * 120) / 60);
  assert.match(said.readLessOften, new RegExp(`every ${minutes} minutes`));
  const claim = (after: number) =>
    Store.use(join(home.folder, "calendar.db"), (store) =>
      store.claimReading(calendar, () => state.attemptedAt + after),
    );
  assert.equal(await claim(16 * 60_000), null);
  assert.notEqual(await claim(state.requests * 120_000), null);
});
