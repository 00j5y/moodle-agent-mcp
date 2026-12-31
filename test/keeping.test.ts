import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Connections, keepEveryMs } from "../src/connections.ts";
import { readSettings } from "../src/settings.ts";
import { Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { connect } from "./fake-moodle/signed-in.ts";

const MINUTE = 60_000;
const PREFERENCES = "/moodle/user/preferences.php";

let home: Home;
let moodle: FakeMoodle;
let now: number;
const clock = () => now;

beforeEach(async () => {
  home = new Home();
  now = Date.now();
  moodle = await startFakeMoodle({ now: () => new Date(now) });
  moodle.sessionTimeout = 300;
});

afterEach(async () => {
  await moodle.close();
  home.remove();
});

const another = () => new Connections(readSettings(home.env));

/** As `watch` does, for so long. */
async function keep(connections: Connections, forMs: number): Promise<void> {
  const end = now + forMs;
  while (now < end) {
    const wait = await connections.keepSession(clock);
    assert.ok(wait !== null && wait >= 0, "the session is still there");
    now += Math.max(wait, 1000);
  }
}

test("three visits fit before the site ends the session", () => {
  assert.equal(keepEveryMs(300), 100_000);
  assert.equal(keepEveryMs(8 * 3600), 30 * MINUTE);
  assert.equal(keepEveryMs(30), 20_000);
  assert.equal(keepEveryMs(0), 5 * MINUTE, "a site that does not tell it");
});

test("the session is kept alive far beyond the delay, by one quiet page", async () => {
  const connections = await connect(home, moodle, "session");
  await keep(connections, 60 * MINUTE);
  const { session } = await connections.vault.read();
  assert.equal(session?.health.problem, null);
  assert.equal(session?.timeout, 300);
  const asked = moodle.requests.map(({ method, path }) => `${method} ${path}`);
  assert.deepEqual([...new Set(asked)], [`GET ${PREFERENCES}`]);
  assert.equal(asked.length, 36, "one every 100 seconds, not more");
});

test("without visits, the site ends the session", async () => {
  const connections = await connect(home, moodle, "session");
  await connections.keepSession(clock);
  now += 6 * MINUTE;
  assert.equal(await connections.keepSession(clock), null);
  const { session } = await connections.vault.read();
  assert.equal(session?.health.problem?.code, "sessionExpired");
});

test("once ended, the site is not asked again", async () => {
  const connections = await connect(home, moodle, "session");
  moodle.expireSessions();
  assert.equal(await connections.keepSession(clock), null);
  moodle.requests.length = 0;
  now += 60 * MINUTE;
  assert.equal(await connections.keepSession(clock), null);
  assert.equal(moodle.requests.length, 0);
});

test("a site out of reach for a while is not a session ended", async () => {
  const connections = await connect(home, moodle, "session");
  moodle.addFault({ path: PREFERENCES, drop: "before", times: 1 });
  assert.equal(await connections.keepSession(clock), MINUTE);
  const failed = (await connections.vault.read()).session?.health.problem;
  assert.equal(failed?.code, "network");
  now += MINUTE;
  assert.ok(await connections.keepSession(clock));
  const { session } = await connections.vault.read();
  assert.equal(session?.health.problem, null);
});

test("two programs keep one session, renewed with each page", async () => {
  moodle.renewSessions = true;
  const connections = await connect(home, moodle, "session");
  const programs = [connections, another(), another()];
  for (let turn = 0; turn < 12; turn += 1) {
    await Promise.all(programs.map((program) => program.keepSession(clock)));
    now += 100_000;
  }
  const { session } = await another().vault.read();
  assert.equal(session?.health.problem, null);
  assert.equal(moodle.requests.length, 12, "one visit for all of them");
});

test("a program started anew goes on with the renewed cookie", async () => {
  moodle.renewSessions = true;
  await connect(home, moodle, "session");
  await another().keepSession(clock);
  now += 100_000;
  await another().keepSession(clock);
  const { session } = await another().vault.read();
  assert.equal(session?.health.problem, null);
});
