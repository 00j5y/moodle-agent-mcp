import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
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
    keyring.set("open");
    assert.match(await home.ask("connection_status", env), /^Not configured/);
  },
);
