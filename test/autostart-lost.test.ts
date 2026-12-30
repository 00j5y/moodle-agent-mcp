import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import { cli } from "./agent.ts";
import {
  assertNothingLeft,
  isThere,
  off,
  on,
  onLinux,
  ready,
  services,
  status,
  systemd,
} from "./autostart-home.ts";
import { preloaded } from "./fast-clock.ts";
import { add, age, home } from "./reminder-home.ts";
import { HOUR } from "./reminders.ts";
import { until } from "./system.ts";

/** Starts a command, whose text can be read before its end. */
function begin(args: string[]) {
  const child = spawn(process.execPath, [cli, ...args], { env: home.env });
  const begun = { said: "", code: once(child, "close").then(([code]) => code) };
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (text) => {
      begun.said += text;
    });
  }
  return begun;
}

const lose = {
  "our file": () => rmSync(home.file("autostart.json")),
  "our folder": () =>
    rmSync(dirname(home.file("autostart.json")), { recursive: true }),
};

for (const [what, remove] of Object.entries(lose)) {
  test(
    `without ${what}, the system is still told to forget it`,
    onLinux,
    async () => {
      for (const [command, answer] of [
        [["autostart", "off"], /^Stopped, and removed from what this/m],
        [["signout"], /^Erased from this computer/m],
      ] as const) {
        await ready();
        await on();
        const { pid } = systemd;
        remove();
        assert.equal(systemd.isEnabled, true);
        assert.match(await home.run([...command]), answer);
        assertNothingLeft(command[0]);
        assert.equal(isThere(pid), false);
      }
      assert.match(await off(), /nothing to stop/);
    },
  );
}

test(
  "a system that does not answer is told, not taken for a yes",
  onLinux,
  async () => {
    await ready();
    await on();
    rmSync(home.file("autostart.json"));
    systemd.set("absent");
    const said = await home.fail(["signout"]);
    assert.match(said, /The system did not answer: it may still start this/);
    assert.ok(home.isVaultEmpty(), "the rest is erased");
  },
);

test(
  "turned on twice at the same time, one does it and it runs",
  onLinux,
  async () => {
    await ready();
    // The first one waits for its first pass.
    systemd.set("idle");
    const first = begin(["autostart", "on"]);
    await until(() => systemd.isEnabled, "its start");
    const file = home.file("autostart.json");
    const written = readFileSync(file, "utf8");
    const second = await home.fail(["autostart", "on"]);
    assert.match(second, /Another window is already turning it on/);
    assert.doesNotMatch(second, /Starting|Done/);
    assert.equal(readFileSync(file, "utf8"), written, "nothing was changed");
    systemd.set("usual");
    systemd.user("login");
    assert.equal(await first.code, 0, first.said);
    assert.match(first.said, /Done: reminders leave/);
    assert.ok(isThere(systemd.pid));
    assert.match(await status(), /on, and running/);
    const held = file.replace(".json", "-on.db");
    assert.equal(existsSync(held), false);

    // One that was killed on the way does not hold the next ones back.
    writeFileSync(held, "");
    await on();
    assert.equal(existsSync(held), false);
    writeFileSync(held, "");
    await off();
    assertNothingLeft();
    assert.equal(existsSync(held), false);
  },
);

/** Loaded before the program: a service has 4 seconds, not 30, to answer. */
const PATIENT = `
import timers from "node:timers/promises";
import { syncBuiltinESMExports } from "node:module";
const sleep = timers.setTimeout;
timers.setTimeout = (ms, ...rest) => sleep(ms === 30_000 ? 4_000 : ms, ...rest);
syncBuiltinESMExports();`;

test(
  "a stop says that it waits for a reminder that leaves, without a cut",
  onLinux,
  async () => {
    await ready();
    const patient = `${services.env.NODE_OPTIONS} ${preloaded(PATIENT)}`;
    systemd.give({ ...services.env, NODE_OPTIONS: patient });
    await on();
    systemd.user("logout");
    add("TP1", 5 * HOUR);
    age();
    services.trouble("telegram", "hangs");
    systemd.user("login");
    await until(() => services.received.length > 0, "the reminder");
    const [sent] = services.received;
    const leaving = begin(["signout"]);
    await until(() => /is not cut: 30 seconds/.test(leaving.said), "a word");
    assert.equal(sent?.gaveUp, false, "still leaving");
    assert.doesNotMatch(leaving.said, /Erased/);
    assert.equal(await leaving.code, 0, leaving.said);
    assert.equal(sent?.gaveUp, true, "the time it had is over");
    assert.match(leaving.said, /Erased from this computer/);
    assertNothingLeft();
  },
);
