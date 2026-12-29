import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { leaked } from "./leaks.ts";

let moodle: FakeMoodle;
let home: Home;

beforeEach(async () => {
  moodle = await startFakeMoodle();
  home = new Home();
});

afterEach(async () => {
  await moodle.close();
  home.remove();
});

test("switching between the environment and the vault keeps the history", async () => {
  const env = { MOODLE_AGENT_CALENDAR_URL: moodle.calendarUrl };
  const forget = () => {
    const db = new DatabaseSync(home.file("calendar.db"));
    db.exec("UPDATE calendar SET attempted_at = 0");
    db.close();
  };
  await home.ask("upcoming_deadlines", env);
  moodle.events.shift();
  forget();
  const changes = async (env = {}) =>
    JSON.parse(await home.ask("recent_changes", env)).changes;
  const before = await changes(env);
  assert.equal(before.length, 1);

  const output = await home.run(
    ["calendar", "--key-file"],
    moodle.calendarUrl,
    env,
  );
  assert.match(output, /MOODLE_AGENT_CALENDAR_URL.*comes before/);
  assert.deepEqual(await changes(), before, "nothing lost, nothing announced");
  forget();
  assert.deepEqual(await changes(), before);
  assert.deepEqual(await changes(env), before);

  // Another calendar has its own history, and hides nothing of the first.
  const other = `${moodle.calendarUrl.replace("=all", "=courses")}`;
  assert.deepEqual(await changes({ MOODLE_AGENT_CALENDAR_URL: other }), []);
  assert.deepEqual(await changes(), before);
});

test("signing out erases everything here, and asks Moodle nothing", async () => {
  await home.run(["calendar", "--key-file"], moodle.calendarUrl);
  await home.run(["key", moodle.url], moodle.key);
  await home.ask("upcoming_deadlines");
  const kept = () =>
    home.files().map((path) => leaked(["carte du ciel"], readFileSync(path)));
  assert.ok(kept().flat().length > 0);
  moodle.requests.length = 0;
  const output = await home.run(["signout"]);
  assert.match(output, /Nothing was sent to Moodle.*until it expires/);
  assert.deepEqual(moodle.requests, []);
  assert.deepEqual(kept().flat(), []);
  for (const path of home.files()) {
    assert.deepEqual(leaked([...moodle.secrets], readFileSync(path)), [], path);
  }
  assert.equal(home.file("vault.key"), "");
  assert.match(await home.ask("connection_status"), /^Not configured/);
  await home.run(["signout"]); // Again: nothing to erase is not a failure.
});

test("signing out erases the link before the dates", async () => {
  await home.run(["calendar", "--key-file"], moodle.calendarUrl);
  await home.ask("upcoming_deadlines");
  const db = new DatabaseSync(home.file("vault.db"));
  db.exec("BEGIN IMMEDIATE"); // An agent that is using the link.
  const dates = () => {
    const known = new DatabaseSync(home.file("calendar.db"));
    const row = known.prepare("SELECT count(*) AS count FROM event").get();
    known.close();
    return row?.count;
  };
  const signedOut = home.run(["signout"]);
  for (let tries = 0; tries < 20; tries += 1) {
    assert.equal(dates(), 3, "a reading could start again with this link");
    await sleep(100);
  }
  db.exec("ROLLBACK");
  db.close();
  await signedOut;
  assert.equal(dates(), 0);
});

test("signing out works even when nothing can be read any more", async () => {
  await home.run(["calendar", "--key-file"], moodle.calendarUrl);
  await home.ask("upcoming_deadlines");
  for (const name of ["vault.db", "calendar.db"]) {
    writeFileSync(home.file(name), "damaged ".repeat(1000));
  }
  assert.match(await home.fail(["calendar"], moodle.calendarUrl), /damaged/);
  assert.match(await home.run(["signout"]), /^Erased from this computer/);
  assert.deepEqual(home.files(), []);
  await home.run(["calendar", "--key-file"], moodle.calendarUrl);
  rmSync(home.file("vault.key"));
  assert.match(await home.run(["status"]), /no longer where it was.*signout/);
  await home.run(["signout"]);
  await home.run(["calendar", "--key-file"], moodle.calendarUrl);
});
