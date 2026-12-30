import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readPaths } from "../src/settings.ts";
import { cli } from "./agent.ts";
import {
  forget,
  isThere,
  off,
  on,
  onLinux,
  ready,
  services,
  status,
  systemd,
} from "./autostart-home.ts";
import { HURRIED, preloaded } from "./fast-clock.ts";
import { home } from "./reminder-home.ts";
import { until } from "./system.ts";

// The same user has this program twice, each with its own data. The system only
// has one place for it.

/**
 * From here on, the commands are those of this installation. A new one each
 * time: they share the folder of the settings, and the key that it holds.
 */
function use(name: string): string {
  home.env.XDG_DATA_HOME = join(home.folder, name);
  return readPaths(home.env).folder;
}

/** What the system reads at the next login. */
const started = () => {
  const { XDG_CONFIG_HOME = "" } = home.env;
  const name = "moodle-agent-mcp.service";
  const unit = join(XDG_CONFIG_HOME, "systemd/user", name);
  return existsSync(unit) ? readFileSync(unit, "utf8") : "";
};

const ours = (folder: string) =>
  existsSync(folder)
    ? readdirSync(folder).filter((name) => /autostart|service/.test(name))
    : [];

const stops = [["autostart", "off"], ["signout"]];

for (const [what, wasOn] of [
  ["that never started", false],
  ["whose place was taken", true],
] as const) {
  test(
    `an installation ${what} leaves the other one alone`,
    onLinux,
    async () => {
      for (const command of stops) {
        const names = ["mine", "other"].map((name) => `${name} ${command[0]}`);
        const [ofMine = "", ofOther = ""] = names;
        const mine = use(ofMine);
        if (wasOn) {
          await ready();
          await on();
        }
        const other = use(ofOther);
        await ready();
        await on();
        const { pid } = systemd;
        const kept = ours(other);

        use(ofMine);
        const file = join(mine, "autostart.json");
        assert.equal(existsSync(file), wasOn);
        // As on Windows, where it goes on until the user logs out.
        const args = [cli, "autostart", "run", file];
        const { env } = home;
        const child = wasOn && spawn(process.execPath, args, { env });
        if (child) {
          await until(
            async () => /on, and running/.test(await status()),
            "its start",
          );
        }
        assert.match(
          await status(),
          /^Automatic start: .* this computer starts the reminders of another installation of this program, not these\. .* autostart on/m,
        );

        const said = await home.run(command);
        assert.match(said, /another installation .*: they were left as they/);
        assert.doesNotMatch(said, /^Stopped/m);
        assert.deepEqual(ours(mine), []);
        if (child) await until(() => child.exitCode === 0, "its end");
        assert.ok(isThere(pid), "the other one runs");
        assert.ok(started().includes(other), "and starts again");
        assert.deepEqual(ours(other), kept);
        use(ofOther);
        assert.match(await status(), /on, and running\. Its last pass/);
      }
    },
  );
}

test("turned on, it takes the place of the other one", onLinux, async () => {
  const other = use("other");
  await ready();
  await on();
  const { pid } = systemd;
  const mine = use("mine");
  await ready();
  await on();
  assert.equal(isThere(pid), false);
  assert.ok(started().includes(mine));
  assert.ok(!started().includes(other));
  assert.match(await status(), /on, and running\. Its last pass/);

  use("other");
  assert.match(
    await status(),
    /^Automatic start: not running\. .* another installation .* Its last pass/m,
  );
  // The place is taken first: when nothing starts, nothing of it stays.
  const { pid: last } = systemd;
  const late = use("late");
  await ready();
  systemd.set("idle");
  await home.fail(["autostart", "on"], "", {
    NODE_OPTIONS: `${services.env.NODE_OPTIONS} ${preloaded(HURRIED)}`,
  });
  assert.deepEqual(ours(late), []);
  assert.equal(systemd.isEnabled, false);
  assert.equal(isThere(last), false);
  assert.match(await status(), /Automatic start: off/);
});

test("the state is asked to the system", onLinux, async () => {
  await ready();
  await on();
  forget();
  const forgotten = /does not start it any more .* autostart on/;
  assert.match(await status(), /on, and running\. This computer does not/);
  assert.match(await status(), forgotten);
  systemd.user("logout");
  const said = await status();
  assert.match(said, /^Automatic start: not running\. This computer does not/m);
  assert.match(said, forgotten);
  assert.doesNotMatch(said, /It starts when you log in/);

  systemd.set("absent");
  const silent = await status();
  assert.match(silent, /not running\. The system did not answer: no way to/);
  assert.match(silent, /^Reminders before each/m, "the rest is still told");
  systemd.set("usual");

  await on();
  assert.match(await status(), /on, and running\. Its last pass/);
  await off();
  assert.match(await status(), /Automatic start: off/);
});
