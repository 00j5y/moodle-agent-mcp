import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { Keyring } from "./keyring.ts";
import { leaked } from "./leaks.ts";

const linuxOnly = {
  skip: process.platform !== "linux" && "its keychain cannot be replaced",
};

let moodle: FakeMoodle;
let home: Home;
let keyring: Keyring | undefined;

beforeEach(async () => {
  moodle = await startFakeMoodle();
  home = new Home();
});

afterEach(async () => {
  await moodle.close();
  home.remove();
  keyring?.remove();
  keyring = undefined;
});

test("one command sets the calendar for every agent", linuxOnly, async () => {
  keyring = new Keyring();
  const { env } = keyring;
  const output = await home.run(["calendar"], `${moodle.calendarUrl}\n`, env);
  assert.match(output, /calendar answers: 3 dates read.*saved, encrypted/);
  assert.doesNotMatch(output, /in a file/);
  assert.equal(home.file("vault.key"), "", "the key is in the keychain only");

  const { deadlines } = JSON.parse(await home.ask("upcoming_deadlines", env));
  assert.equal(deadlines.length, 3);
  assert.match(await home.run(["status"], "", env), /calendar is connected/);

  const [vaultKey = ""] = Object.values(keyring.entries);
  assert.match(vaultKey, /^[0-9a-f]{64}$/);
  assert.deepEqual(leaked([vaultKey], keyring.calls), []);
  for (const path of home.files()) {
    assert.deepEqual(leaked([vaultKey], readFileSync(path)), [], path);
  }
  assert.match(
    await home.run(["signout"], "", env),
    /^Erased from this computer/,
  );
  assert.deepEqual(keyring.entries, {});
});

test(
  "without a keychain, nothing is saved unless the user chooses a file",
  linuxOnly,
  async () => {
    keyring = new Keyring();
    const { env } = keyring;
    keyring.set("absent");
    const link = moodle.calendarUrl;
    const refused = await home.fail(["calendar"], link, env);
    assert.match(
      refused,
      /No keychain answers.*nothing was saved.*--key-file/s,
    );
    assert.deepEqual(moodle.requests, [], "found out before anything else");
    assert.match(await home.ask("connection_status", env), /^Not configured/);

    const accepted = await home.run(["calendar", "--key-file"], link, env);
    assert.match(accepted, /in a file of your account: .*vault\.key/);
    assert.match(accepted, /can read everything/);
    // The next commands go on with the same choice.
    await home.run(["key", moodle.url], moodle.key, env);
    assert.match(
      await home.ask("connection_status", env),
      /calendar is connected/,
    );
  },
);

test(
  "a computer without the program of the keychain does not wait for it",
  linuxOnly,
  async () => {
    const env = { PATH: home.folder };
    const started = performance.now();
    assert.match(
      await home.fail(["calendar"], moodle.calendarUrl, env),
      /No keychain answers/,
    );
    assert.ok(
      performance.now() - started < 20_000,
      "ends once it has answered",
    );
  },
);

test(
  "a keychain that does not keep the key is noticed",
  linuxOnly,
  async () => {
    keyring = new Keyring();
    const { env } = keyring;
    keyring.set("forgetful");
    assert.match(
      await home.fail(["calendar"], moodle.calendarUrl, env),
      /keychain.*refused/s,
    );
    assert.deepEqual(moodle.requests, []);
    assert.match(await home.ask("connection_status", env), /^Not configured/);
  },
);

test(
  "a key that cannot be read back does not stay in the keychain",
  linuxOnly,
  async () => {
    keyring = new Keyring();
    const { env } = keyring;
    const link = moodle.calendarUrl;
    keyring.set("unreadable");
    const erased = await home.fail(["calendar"], link, env);
    assert.match(erased, /locked, or it refused access/);
    assert.deepEqual(keyring.entries, {});

    keyring.set("closing");
    const left = await home.fail(["calendar"], link, env);
    assert.match(left, /neither read nor erased.*by hand.*moodle-agent-mcp/s);
    assert.doesNotMatch(left, /Nothing was erased/);
    const [key = "", ...others] = Object.values(keyring.entries);
    assert.deepEqual(others, []);
    assert.deepEqual(leaked([key], left), []);

    // The next one takes its place, and signing out erases it.
    keyring.set("open");
    await home.run(["calendar"], link, env);
    assert.equal(Object.keys(keyring.entries).length, 1);
    await home.run(["signout"], "", env);
    assert.deepEqual(keyring.entries, {});
  },
);

test("a key that another program uses is never erased", linuxOnly, async () => {
  keyring = new Keyring();
  const { env } = keyring;
  keyring.set("taken");
  const link = moodle.calendarUrl;
  assert.match(await home.fail(["calendar"], link, env), /refused access/);
  assert.deepEqual(Object.values(keyring.entries), ["0".repeat(64)]);

  // Nor the one of a vault, when the keychain stops giving it back.
  keyring.set("open");
  await home.run(["calendar"], link, env);
  const { entries } = keyring;
  keyring.set("unreadable");
  await home.fail(["calendar"], link, env);
  assert.deepEqual(keyring.entries, entries);
});

test("one question to an agent asks the keychain once", linuxOnly, async () => {
  keyring = new Keyring();
  const { env } = keyring;
  await home.run(["calendar"], moodle.calendarUrl, env);
  const before = keyring.calls.length;
  assert.match(await home.ask("connection_status", env), /calendar is conn/);
  const asked = keyring.calls.slice(before).trim().split("\n");
  assert.equal(asked.length, 1, asked.join("\n"));
  assert.match(asked[0] ?? "", /^lookup /);
});

test(
  "agents can write while the keychain asks a question",
  linuxOnly,
  async () => {
    keyring = new Keyring();
    const { env } = keyring;
    await home.run(["calendar"], moodle.calendarUrl, env);
    const before = keyring.calls.length;
    keyring.set("asking");
    const changed = home.run(["calendar"], moodle.calendarUrl, env);
    try {
      while (keyring.calls.length === before) await sleep(20);
      const agent = new DatabaseSync(home.file("vault.db"), { timeout: 0 });
      agent.exec("BEGIN IMMEDIATE");
      agent.close();
    } finally {
      keyring.set("open");
    }
    assert.match(await changed, /saved, encrypted/);
  },
);

test("signing out erases the link before the dates", linuxOnly, async () => {
  keyring = new Keyring();
  const { env } = keyring;
  await home.run(["calendar"], moodle.calendarUrl, env);
  await home.ask("upcoming_deadlines", env);
  const files = [home.file("vault.db"), home.file("calendar.db")];
  const count = (file: string | undefined, table: string) => {
    // The command can be writing at this very moment.
    const db = new DatabaseSync(file ?? "", { timeout: 5_000 });
    try {
      return db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count;
    } finally {
      db.close();
    }
  };
  keyring.set("slow");
  let isOver = false;
  const signedOut = home.run(["signout"], "", env).finally(() => {
    isOver = true;
  });
  let seen = 0;
  while (!isOver) {
    // With the link still there, a reading could write the dates again. The
    // link is looked at last: it can go between the two.
    const dates = count(files[1], "event");
    if (count(files[0], "vault") === 0) break;
    assert.equal(dates, 3);
    seen += 1;
    await sleep(50);
  }
  assert.ok(seen > 0);
  await signedOut;
  assert.equal(count(files[1], "event"), 0);
});

test(
  "a locked keychain is explained, and loses nothing",
  linuxOnly,
  async () => {
    keyring = new Keyring();
    const { env } = keyring;
    await home.run(["calendar"], moodle.calendarUrl, env);
    const { entries } = keyring;
    const vault = readFileSync(home.file("vault.db"));

    keyring.set("locked");
    const status = await home.ask("connection_status", env);
    assert.match(status, /locked, or it refused access\. Nothing was erased/);
    assert.match(await home.fail(["calendar"], "x", env), /locked/);
    assert.match(await home.ask("upcoming_deadlines", env), /locked/);
    assert.deepEqual(readFileSync(home.file("vault.db")), vault);
    assert.deepEqual(keyring.entries, entries);

    // The environment does not need the vault: the calendar goes on.
    const link = { MOODLE_AGENT_CALENDAR_URL: moodle.calendarUrl };
    const both = await home.ask("connection_status", { ...env, ...link });
    assert.match(both, /calendar is connected.*state unknown.*locked/s);

    keyring.set("open");
    assert.match(
      await home.ask("connection_status", env),
      /calendar is connected/,
    );

    keyring.set("locked");
    const left = await home.run(["signout"], "", env);
    assert.match(left, /Erased.*could not be erased from the keychain/s);
    assert.doesNotMatch(left, /Nothing was erased/);
    keyring.set("open");
    assert.match(await home.ask("connection_status", env), /^Not configured/);
  },
);
