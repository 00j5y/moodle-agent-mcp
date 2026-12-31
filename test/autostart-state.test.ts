import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { messagesFor } from "../src/messages.ts";
import {
  assertNothingLeft,
  files,
  isThere,
  off,
  on,
  onLinux,
  ready,
  services,
  status,
  systemd,
} from "./autostart-home.ts";
import { ACCESS } from "./fake-services.ts";
import { fastClock, preloaded } from "./fast-clock.ts";
import { Keyring } from "./keyring.ts";
import { add, age, home, moodle } from "./reminder-home.ts";
import { HOUR } from "./reminders.ts";
import { until } from "./system.ts";

test("a locked keychain is not asked at each pass", onLinux, async () => {
  const keyring = new Keyring();
  // Both imitations come before what this computer has under the same names.
  const PATH = [keyring.folder, home.env.PATH].join(delimiter);
  Object.assign(home.env, keyring.env, { PATH });
  try {
    await home.run(["calendar"], moodle.calendarUrl);
    const { discordWebhook } = ACCESS.discord;
    await home.run(["destination", "add", "discord"], discordWebhook);
    // The system starts it without what gives access to the keychain.
    assert.match(await on(), /Done: .*\n.*No keychain answers/);
    assert.ok(systemd.isEnabled, "by our own systemd, not the true one");

    systemd.user("logout");
    keyring.set("locked");
    systemd.give({
      ...services.env,
      ...keyring.env,
      NODE_OPTIONS: `${services.env.NODE_OPTIONS} ${preloaded(fastClock(6))}`,
    });
    systemd.user("login");
    await until(() => !isThere(systemd.pid), "its end");
    const text = readFileSync(home.file("autostart-last.json"), "utf8");
    const { endedAt, problem } = JSON.parse(text);
    assert.equal(problem.code, "keychainRefused");
    // Once more after 5 minutes, then every hour.
    assert.equal(Math.round((endedAt - Date.now()) / HOUR), 4);
  } finally {
    keyring.remove();
  }
});

test("the state says why nothing leaves", onLinux, async () => {
  await ready();
  await on();
  // Stopped the hard way: the next one can still start.
  process.kill(systemd.pid, "SIGKILL");
  await until(() => !isThere(systemd.pid), "its end");
  assert.match(await status(), /on, but not running now/);
  systemd.user("login");
  await until(async () => /on, and running/.test(await status()), "its start");

  // The program was moved, or its Node.js was replaced.
  const file = home.file("autostart.json");
  const known = JSON.parse(readFileSync(file, "utf8"));
  for (const name of ["node", "program"]) {
    const gone = join(home.folder, "gone", name);
    writeFileSync(file, JSON.stringify({ ...known, [name]: gone }));
    const said = await status();
    assert.match(said, /Automatic start: broken/);
    assert.ok(said.includes(gone), said);
  }
  // Turned off, but the system still starts it: it leaves at once.
  add("TP1", 5 * HOUR);
  age();
  systemd.user("logout");
  writeFileSync(file, JSON.stringify({ ...known, id: "" }));
  systemd.user("login");
  await until(() => !isThere(systemd.pid), "its end");
  assert.deepEqual(services.take(), []);
  assert.match(
    await status(),
    /Automatic start: stopped, but the system may still know it/,
  );
  await on();
  assert.match(await status(), /on, and running/);

  // The key that opens our secrets was lost: told with the last pass.
  rmSync(home.file("vault.key"));
  systemd.user("logout");
  systemd.user("login");
  const { problems } = messagesFor("en", (name) => name);
  const [lost = ""] = problems.vaultKeyMissing("").split(":");
  await until(async () => {
    const [, last = ""] = (await status()).split("Its last pass");
    return last.includes(lost);
  }, "the problem");

  // Our file says nothing any more, but the system goes on.
  writeFileSync(file, "{");
  assert.match(
    await status(),
    /Automatic start: stopped, but the system may still know it/,
  );
  await off();
  assertNothingLeft();
});

test(
  "a stop that the system does not follow is not forgotten",
  onLinux,
  async () => {
    await ready();
    await on();
    const { pid } = systemd;
    // It stops by itself, and our files are gone, but the system keeps it.
    systemd.set("absent");
    const said = await home.fail(["autostart", "off"]);
    assert.match(said, /The system did not answer: it may still start this/);
    assert.doesNotMatch(said, /^Stopped/m);
    await until(() => !isThere(pid), "its end");
    assert.deepEqual(files(), []);
  },
);
