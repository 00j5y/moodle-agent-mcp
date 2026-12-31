import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Connections } from "../src/connections.ts";
import { commandLine } from "../src/context.ts";
import { tellCut } from "../src/cut-notice.ts";
import type { Destination } from "../src/destinations.ts";
import { messagesFor } from "../src/messages.ts";
import { readSettings } from "../src/settings.ts";
import { TimeZone } from "../src/timezone.ts";
import { Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { connect } from "./fake-moodle/signed-in.ts";
import { fastClock, preloaded } from "./fast-clock.ts";

const TITLE = "Moodle: the session is over";

const count = (text: string, part: string) => text.split(part).length - 1;

let home: Home;
let moodle: FakeMoodle;

beforeEach(async () => {
  home = new Home();
  moodle = await startFakeMoodle();
  await home.run(["settings", "destinations", "terminal"]);
});

afterEach(async () => {
  await moodle.close();
  home.remove();
});

test("a session ended by the site is told once, with what to do", async () => {
  await connect(home, moodle, "session");
  moodle.expireSessions();
  const said = await home.fail(["remind"]);
  assert.equal(count(said, TITLE), 1, said);
  assert.match(said, /cli\.ts signin/);
  moodle.requests.length = 0;
  for (let pass = 0; pass < 2; pass += 1) {
    assert.equal(count(await home.fail(["remind"]), TITLE), 0);
  }
  assert.equal(moodle.requests.length, 0, "no loop on the site");
});

test("with a calendar link, its reminders go on", async () => {
  await connect(home, moodle, "session");
  moodle.expireSessions();
  const env = { MOODLE_AGENT_CALENDAR_URL: moodle.calendarUrl };
  const said = await home.run(["remind"], "", env);
  assert.equal(count(said, TITLE), 1, said);
});

test("it waits for the end of the quiet hours", async () => {
  await connect(home, moodle, "session");
  moodle.expireSessions();
  await home.run(["settings", "quiet", "00:00", "23:59"]);
  assert.equal(count(await home.fail(["remind"]), TITLE), 0);
  await home.run(["settings", "quiet", "off"]);
  assert.equal(count(await home.fail(["remind"]), TITLE), 1);
});

test("a new sign-in is a new session, told again if it ends", async () => {
  const env = { MOODLE_AGENT_CALENDAR_URL: moodle.calendarUrl };
  for (let signIn = 0; signIn < 2; signIn += 1) {
    await connect(home, moodle, "session");
    moodle.expireSessions();
    const said = await home.run(["remind"], "", env);
    assert.equal(count(said, TITLE), 1, said);
  }
});

test("a watch says it once, pass after pass", async () => {
  await connect(home, moodle, "session");
  moodle.expireSessions();
  const env = { NODE_OPTIONS: preloaded(fastClock(4)) };
  const said = await home.run(["watch"], "", env);
  assert.equal(count(said, TITLE), 1, said);
});

test("setup needs no calendar link with a session, and warns of UTC", async () => {
  await connect(home, moodle, "session");
  const env = { TZ: "UTC", MOODLE_AGENT_TIMEZONE: "" };
  const { output } = await home.try(["setup"], { env });
  assert.match(output, /without a calendar link/);
  assert.match(output, /set to UTC/);
  const elsewhere = { TZ: "UTC", MOODLE_AGENT_TIMEZONE: "Europe/Paris" };
  const again = await home.try(["setup"], { env: elsewhere });
  assert.doesNotMatch(again.output, /set to UTC/);
});

test("the status never calls a session it just found over active", async () => {
  await connect(home, moodle, "session");
  moodle.expireSessions();
  const said = await home.run(["status"]);
  assert.match(said, /The Moodle session is over/);
  assert.doesNotMatch(said, /Moodle session \(.*\): active/);
});

/** A destination that takes its time, and counts what left. */
function slow(sent: string[], ms: number) {
  return {
    name: "slow",
    send: async () => {
      await sleep(ms);
      sent.push("sent");
    },
  };
}

async function cutSession() {
  const connections = await connect(home, moodle, "session");
  moodle.expireSessions();
  const { session } = await connections.vault.read();
  assert.ok(session);
  await connections.confirmSession(session.signedInAt).catch(() => {});
  const tell = (destination: Destination, from = connections) =>
    tellCut(
      from,
      [destination],
      messagesFor("en", commandLine),
      { quiet: null, zone: new TimeZone("Europe/Paris") },
      new AbortController().signal,
    );
  return { connections, signedInAt: session.signedInAt, tell };
}

test("two programs that see the cut together send one message", async () => {
  const { tell } = await cutSession();
  const sent: string[] = [];
  const other = new Connections(readSettings(home.env));
  await Promise.all([
    tell(slow(sent, 1500)),
    sleep(500).then(() => tell(slow(sent, 1500), other)),
  ]);
  await tell(slow(sent, 0));
  assert.equal(sent.length, 1);
});

test("a message that a killed program never sent leaves later", async (t) => {
  const { connections, signedInAt, tell } = await cutSession();
  assert.ok(await connections.claimCut(signedInAt, "slow"));
  const sent: string[] = [];
  await tell(slow(sent, 0));
  assert.equal(sent.length, 0);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 10 * 60_000 });
  await tell(slow(sent, 0));
  assert.equal(sent.length, 1);
});

test("a message that did not leave is tried again", async () => {
  const { tell } = await cutSession();
  const down = {
    name: "slow",
    send: () => Promise.reject(new Error("down")),
  };
  await assert.rejects(tell(down));
  const sent: string[] = [];
  await tell(slow(sent, 0));
  assert.equal(sent.length, 1);
});
