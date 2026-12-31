import assert from "node:assert/strict";
import { test } from "node:test";
import type { Trouble } from "./fake-services.ts";
import { HOUR } from "./reminders.ts";
import {
  add,
  BACK,
  count,
  FAILS,
  moodle,
  received,
  services,
  watch,
} from "./two-destinations.ts";

// A destination that does not work is not said to work again.

test("a deadline that is over repairs no destination", async () => {
  moodle.events.length = 0;
  add("TP1", HOUR / 5);
  services.trouble("discord", ...Array<Trouble>(20).fill(FAILS));
  const output = await watch(6);
  assert.deepEqual(received(), { discord: 3, slack: 1 });
  assert.match(output, /discord: a message did not leave/);
  assert.doesNotMatch(output, BACK);
});

test("Moodle that answers again repairs no destination", async () => {
  moodle.addFault({
    path: "/moodle/calendar/export_execute.php",
    status: 503,
    times: 1,
  });
  services.trouble("discord", ...Array<Trouble>(20).fill(FAILS));
  const output = await watch(4);
  assert.match(output, /503.*discord: a message did not leave/s);
  assert.doesNotMatch(output, BACK);
});

test("Moodle that answers again, with nothing to send, proves no sending", async () => {
  moodle.events.length = 0;
  moodle.addFault({
    path: "/moodle/calendar/export_execute.php",
    status: 503,
    times: 3,
  });
  const output = await watch(6);
  assert.equal(count(output, "503"), 1, "said once, not at each pass");
  assert.match(output, /503.*That problem is over\./s);
  assert.doesNotMatch(output, BACK);
  assert.deepEqual(received(), { discord: 0, slack: 0 });
});
