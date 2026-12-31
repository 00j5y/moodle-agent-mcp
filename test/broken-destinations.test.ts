import assert from "node:assert/strict";
import { test } from "node:test";
import type { Trouble } from "./fake-services.ts";
import { HOUR } from "./reminders.ts";
import {
  add,
  BACK,
  change,
  count,
  FAILS,
  home,
  moodle,
  REFUSES,
  received,
  services,
  watch,
} from "./two-destinations.ts";

// What the user is told when one destination out of two does not work.

test("a command left open never says it works again while it does not", async () => {
  services.trouble("discord", ...Array<Trouble>(20).fill(FAILS));
  // Tried at 0, 5, 10 and 25 minutes, and left alone in between.
  const output = await watch(8);
  assert.deepEqual(received(), { discord: 4, slack: 1 });
  assert.equal(count(output, "discord: a message did not leave."), 1, output);
  assert.match(output, /did not leave\. Next try from .*\d\d:\d\d\. Discord/);
  assert.doesNotMatch(output, BACK);
});

test("a refusal is said once, and is not taken for a repair", async () => {
  services.trouble("discord", REFUSES);
  const output = await watch(6, { MOODLE_AGENT_LANG: "fr" });
  assert.deepEqual(received(), { discord: 1, slack: 1 });
  assert.equal(count(output, "discord : un message n'est pas parti."), 1);
  assert.match(output, / Plus d'essai avant .*destination add discord$/m);
  assert.doesNotMatch(output, BACK);
});

test("a command left open says that a destination works once it does", async () => {
  services.trouble("discord", FAILS, FAILS, FAILS);
  const output = await watch(8);
  assert.deepEqual(received(), { discord: 4, slack: 1 });
  const said = /did not leave.*\ndiscord: reminders work again\.\n.*Stopped/s;
  assert.match(output, said);
  assert.equal(count(output, BACK), 1, output);
});

test("a command left open says when it stops trying", async () => {
  moodle.events.length = 0;
  add("TP1", 20 * HOUR);
  services.trouble("discord", ...Array<Trouble>(20).fill(FAILS));
  await home.fail(["remind"]);
  // The last wait is 12 hours long.
  change(
    `UPDATE destination SET failures = 6, failed_at = failed_at - ${8 * HOUR}
      WHERE name = 'discord'`,
  );
  const output = await watch(150);
  assert.deepEqual(received(), { discord: 3, slack: 1 });
  const said = output.match(
    /discord: a message did not leave\. (Next|No other)/g,
  );
  assert.deepEqual(said, [
    "discord: a message did not leave. Next",
    "discord: a message did not leave. No other",
  ]);
});
