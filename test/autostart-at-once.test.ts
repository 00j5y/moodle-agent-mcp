import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertNothingLeft,
  begin,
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
import { preloaded } from "./fast-clock.ts";
import { add, age, home } from "./reminder-home.ts";
import { HOUR } from "./reminders.ts";
import { until } from "./system.ts";

// The automatic start, while something else is going on.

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

/**
 * Loaded before the program: the time that a service has to answer is over when
 * this file is there, and not after 30 seconds.
 */
const patient = (over: string) => `
import { existsSync } from "node:fs";
import timers from "node:timers/promises";
import { syncBuiltinESMExports } from "node:module";
const sleep = timers.setTimeout;
timers.setTimeout = async (ms, value, options) => {
  if (ms !== 30_000) return sleep(ms, value, options);
  while (!existsSync(${JSON.stringify(over)})) await sleep(50, null, options);
  return value;
};
syncBuiltinESMExports();`;

/** The system ends what it started. What it has forgotten ends by itself. */
const stops = [
  [["signout"], () => {}, /^Erased from this computer/m],
  [["autostart", "off"], () => forget(), /^Stopped, and removed/m],
] as const;

for (const [args, before, over] of stops) {
  test(
    `${args.join(" ")} waits for a reminder that leaves, without a cut`,
    onLinux,
    async () => {
      await ready();
      const enough = join(home.folder, "enough");
      const { NODE_OPTIONS } = services.env;
      systemd.give({
        ...services.env,
        NODE_OPTIONS: `${NODE_OPTIONS} ${preloaded(patient(enough))}`,
      });
      await on();
      systemd.user("logout");
      add("TP1", 5 * HOUR);
      age();
      services.trouble("telegram", "hangs");
      systemd.user("login");
      await until(() => services.received.length > 0, "the reminder");
      const [sent] = services.received;
      before();
      const leaving = begin([...args]);
      try {
        const isTold = () => /is not cut: 30 seconds/.test(leaving.said);
        await until(isTold, "a word");
        assert.equal(sent?.gaveUp, false, "still leaving");
        assert.doesNotMatch(leaving.said, over);
      } finally {
        // It would wait for ever, and the cleaning up for it.
        writeFileSync(enough, "");
      }
      assert.equal(await leaving.code, 0, leaving.said);
      assert.equal(sent?.gaveUp, true, "once its time is over");
      assert.match(leaving.said, over);
      await until(() => !isThere(systemd.pid), "its end");
      assertNothingLeft();
    },
  );
}
