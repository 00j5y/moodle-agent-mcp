import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { CalendarLink } from "../src/calendar-link.ts";
import { Connections, healthy } from "../src/connections.ts";
import { READ_EVERY_MS, RETRY_AFTER_MS } from "../src/spacing.ts";
import type { Secrets } from "../src/vault.ts";
import { Home } from "./agent.ts";
import { Browser } from "./fake-moodle/browser.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";

const START = Date.UTC(2027, 0, 11, 8);

let moodle: FakeMoodle;
let home: Home;
let now: number;

beforeEach(async () => {
  moodle = await startFakeMoodle();
  home = new Home();
  now = START;
});

afterEach(async () => {
  await moodle.close();
  home.remove();
});

/** What one agent uses. All of them share the same vault. */
function connections(link: string | null = null): Connections {
  return new Connections({
    link: link === null ? null : new CalendarLink(link),
    vaultFile: join(home.folder, "vault.db"),
    keyFile: join(home.folder, "settings", "vault.key"),
  });
}

async function signIn(): Promise<Connections> {
  const browser = new Browser();
  await browser.signIn(moodle);
  const value = browser.cookies.get("MoodleSession") ?? "";
  const agent = connections();
  await agent.vault.prepare("file");
  await agent.vault.update((secrets) => {
    secrets.session = {
      site: moodle.url,
      cookies: [{ name: "MoodleSession", value }],
      signedInAt: now,
      health: healthy(now),
    };
    secrets.key = {
      site: moodle.url,
      token: moodle.key,
      health: healthy(now),
    };
  });
  moodle.requests.length = 0;
  return agent;
}

const codes = ({ session, key }: Secrets) => [
  session?.health.problem?.code,
  key?.health.problem?.code,
];

test("checks only when asked, and not more often than every 15 minutes", async () => {
  const agent = await signIn();
  for (const [wait, requests] of [
    [0, 0],
    [READ_EVERY_MS - 1, 0],
    [1, 2],
    [READ_EVERY_MS - 1, 2],
    [1, 4],
  ] as const) {
    now += wait;
    assert.deepEqual(codes(await agent.check(() => now)), [
      undefined,
      undefined,
    ]);
    assert.equal(moodle.requests.length, requests);
  }
  const { session } = await agent.vault.read();
  assert.deepEqual(session?.health, healthy(now));
  assert.equal(session.signedInAt, START);
});

test("two agents that ask together send one check", async () => {
  await signIn();
  now += READ_EVERY_MS;
  moodle.addFault({ path: "/moodle/", delayMs: 200 });
  const answers = await Promise.all(
    [connections(), connections()].map((agent) => agent.check(() => now)),
  );
  assert.equal(moodle.requests.length, 2, "one for the session, one the key");
  assert.deepEqual(answers.map(codes), [
    [undefined, undefined],
    [undefined, undefined],
  ]);
});

test("a site that fails is asked again after a minute", async () => {
  const agent = await signIn();
  moodle.addFault({ path: "/moodle/", status: 503 });
  now += READ_EVERY_MS;
  const failing = await agent.check(() => now);
  assert.deepEqual(codes(failing), ["httpStatus", "httpStatus"]);
  assert.equal(failing.session?.health.okAt, START);
  now += RETRY_AFTER_MS - 1;
  await agent.check(() => now);
  assert.equal(moodle.requests.length, 2);
  moodle.clearFaults();
  now += 1;
  assert.deepEqual(codes(await agent.check(() => now)), [undefined, undefined]);
});

test("does not insist once Moodle has closed the session or the key", async () => {
  const agent = await signIn();
  moodle.expireSessions();
  moodle.key = "another";
  now += READ_EVERY_MS;
  const over = ["sessionExpired", "keyRefused"];
  assert.deepEqual(codes(await agent.check(() => now)), over);
  const requests = moodle.requests.length;
  now += 30 * READ_EVERY_MS;
  assert.deepEqual(codes(await agent.check(() => now)), over);
  assert.equal(moodle.requests.length, requests);
});

test("keeps the session that Moodle renews", async () => {
  const agent = await signIn();
  moodle.renewSessions = true;
  for (let turn = 0; turn < 3; turn += 1) {
    now += READ_EVERY_MS;
    assert.deepEqual(codes(await agent.check(() => now)), [
      undefined,
      undefined,
    ]);
  }
});

test("a session that Moodle has just replaced is still hidden", async () => {
  const agent = await signIn();
  const value = async () =>
    (await agent.vault.read()).session?.cookies[0]?.value ?? "";
  const old = await value();
  const next = randomBytes(16).toString("hex");
  await agent.withSession(now, async (_site, jar) => {
    jar.cookies = [{ name: "MoodleSession", value: next }];
  });
  assert.equal(await value(), next);
  const hide = await agent.secretHider();
  assert.equal(hide(`before ${old}, now ${next}.`), "before …, now ….");
});

test("a late answer does not replace what the user set meanwhile", async () => {
  const agent = await signIn();
  moodle.expireSessions();
  moodle.key = "another";
  moodle.addFault({ path: "/moodle/", delayMs: 300 });
  now += READ_EVERY_MS;
  const late = agent.check(() => now);
  while (moodle.requests.length < 2) await new Promise(setImmediate);
  const token = randomBytes(16).toString("hex");
  await connections().vault.update(({ session, key }) => {
    assert.ok(session && key);
    session.signedInAt = now + 1;
    session.health = healthy(now + 1);
    key.token = token;
    key.health = healthy(now + 1);
  });
  await late;
  const { session, key } = await agent.vault.read();
  assert.deepEqual(session?.health, healthy(now + 1));
  assert.deepEqual(key?.health, healthy(now + 1));
  assert.equal(key.token, token);
});

test("the environment comes first, without opening the vault", async () => {
  const saved = `${moodle.calendarUrl}&saved`;
  const agent = await signIn();
  // Without a link, the session gives the dates.
  assert.equal((await agent.calendarLink()).isSession, true);
  await agent.vault.update((secrets) => {
    secrets.calendar = saved;
  });
  assert.equal((await agent.calendarLink()).id, new CalendarLink(saved).id);

  const { id } = new CalendarLink(moodle.calendarUrl);
  assert.equal((await connections(moodle.calendarUrl).calendarLink()).id, id);
  writeFileSync(agent.vault.path, "damaged ".repeat(1000));
  assert.equal((await connections(moodle.calendarUrl).calendarLink()).id, id);
  await assert.rejects(connections().calendarLink(), {
    code: "vaultDamaged",
  });
});
