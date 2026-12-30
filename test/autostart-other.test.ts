import assert from "node:assert/strict";
import { test } from "node:test";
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
import {
  leavesTheOtherAlone,
  ours,
  started,
  use,
} from "./two-installations.ts";

test(
  "an installation that never started leaves the other one alone",
  onLinux,
  () => leavesTheOtherAlone(false),
);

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
