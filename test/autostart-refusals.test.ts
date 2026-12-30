import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { cli } from "./agent.ts";
import {
  assertNothingLeft,
  connected,
  isThere,
  on,
  onLinux,
  ready,
  services,
  status,
  systemd,
} from "./autostart-home.ts";
import { preloaded } from "./fast-clock.ts";
import { home } from "./reminder-home.ts";
import { until } from "./system.ts";

/** Loaded before the command: a wait for something else lasts no time. */
const HURRIED = `
import timers from "node:timers/promises";
import { syncBuiltinESMExports } from "node:module";
const now = Date.now;
const sleep = timers.setTimeout;
let skipped = 0;
Date.now = () => now() + skipped;
timers.setTimeout = (ms, ...rest) => {
  if (ms === 200) skipped += 10_000;
  return sleep(ms, ...rest);
};
syncBuiltinESMExports();`;

test("nothing starts before there is something to send", onLinux, async () => {
  assert.match(await home.fail(["autostart", "on"]), /calendar/);
  await connected();
  const nowhere = await home.fail(["autostart", "on"]);
  assert.match(nowhere, /nowhere to send reminders.*destination add discord/);
  assert.equal(systemd.calls, "");
  assertNothingLeft();
  assert.doesNotMatch(await status(), /Automatic start/, "nothing to offer");
});

test(
  "a system that starts nothing is explained, and nothing is left",
  onLinux,
  async () => {
    await ready();
    systemd.set("absent");
    const absent = await home.fail(["autostart", "on"]);
    assert.match(
      absent,
      /takes a session with systemd.*Nothing was changed.* watch$/m,
    );
    assertNothingLeft("absent");

    // Neither this program.
    const missing = await home.fail(["autostart", "on"], "", {
      PATH:
        dirname(process.execPath) === "/usr/bin"
          ? "/nowhere"
          : dirname(process.execPath),
    });
    assert.match(missing, /takes a session with systemd/);
    assertNothingLeft("missing");

    systemd.set("refusing");
    const refused = await home.fail(["autostart", "on"]);
    assert.match(refused, /refused to change what it starts \(systemctl 1\)/);
    assert.doesNotMatch(refused, /Access denied/);
    assertNothingLeft("refusing");

    systemd.set("idle");
    const idle = await home.fail(["autostart", "on"], "", {
      NODE_OPTIONS: `${services.env.NODE_OPTIONS} ${preloaded(HURRIED)}`,
    });
    assert.match(
      idle,
      /accepted, but nothing started: it was turned off again/,
    );
    assertNothingLeft("idle");
    assert.match(await status(), /Automatic start: off/);
  },
);

test("Ctrl+C during the first pass turns it off again", onLinux, async () => {
  await ready();
  systemd.set("idle");
  const child = spawn(process.execPath, [cli, "autostart", "on"], {
    env: home.env,
  });
  let said = "";
  child.stderr.setEncoding("utf8").on("data", (text) => {
    said += text;
  });
  await until(() => systemd.isEnabled, "its start");
  child.kill("SIGINT");
  const [code] = await once(child, "close");
  assert.equal(code, 1);
  assert.match(said, /Cancelled/);
  assertNothingLeft();
});

test(
  "a newer version of the program is started again by the system",
  onLinux,
  async () => {
    await ready();
    await on();
    systemd.user("logout");
    const db = new DatabaseSync(home.file("calendar.db"));
    db.exec("PRAGMA user_version = 999");
    db.close();
    const { code } = await home.try([
      "autostart",
      "run",
      home.file("autostart.json"),
    ]);
    assert.equal(code, 1, "a failure for the system, that tries again");
  },
);

test("signing out tells a stop that the system refused", onLinux, async () => {
  await ready();
  await on();
  const { pid } = systemd;
  systemd.set("holding");
  const said = await home.fail(["signout"]);
  assert.match(said, /refused to change what it starts/);
  assert.ok(home.isVaultEmpty(), "the rest is erased");
  await until(() => !isThere(pid), "its end");
});
