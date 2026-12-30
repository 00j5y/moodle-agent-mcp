import assert from "node:assert/strict";
import { test } from "node:test";
import { change, FAILS, home, received, services } from "./two-destinations.ts";

// A reminder that did not leave is not forgotten: the user is told why it waits.

test("a reminder that waits for its next try is not nothing", async () => {
  services.trouble("discord", FAILS);
  const first = await home.fail(["remind"]);
  assert.match(first, /^slack: messages sent: 1\.$/m);
  assert.match(first, /^discord: a message did not leave\. Next try from/m);
  assert.deepEqual(received(), { discord: 1, slack: 1 });

  // Too early for another try.
  const [english, french] = await Promise.all([
    home.fail(["remind"]),
    home.fail(["remind"], "", { MOODLE_AGENT_LANG: "fr" }),
  ]);
  assert.match(
    english,
    /^discord: .* Next try from .*\d\d:\d\d\. Discord \(500\).*\n$/,
  );
  assert.match(
    french,
    /^discord : .* Prochain essai .*\d\d:\d\d\. Discord \(500\).*\n$/,
  );
  assert.deepEqual(received(), { discord: 0, slack: 0 });

  change("UPDATE destination SET failed_at = failed_at - 60000");
  assert.equal(await home.run(["remind"]), "discord: messages sent: 1.\n");
  assert.equal(await home.run(["remind"]), "Nothing to send for now.\n");
});

test("a reminder that is not tried any more is not nothing either", async () => {
  services.trouble("discord", FAILS);
  await home.fail(["remind"]);
  change("UPDATE destination SET failures = 8 WHERE name = 'discord'");
  const [english, french] = await Promise.all([
    home.fail(["remind"]),
    home.fail(["remind"], "", { MOODLE_AGENT_LANG: "fr" }),
  ]);
  assert.match(english, /^discord: .* No other try until .*something new/);
  assert.match(english, /destination test discord/);
  assert.match(french, /^discord : .* Plus d'essai avant .*du nouveau/);
  assert.match(french, /destination test discord/);
  assert.deepEqual(received(), { discord: 1, slack: 1 });

  // As told: once it answers to a test, what is due leaves.
  await home.run(["destination", "test", "discord"]);
  assert.equal(await home.run(["remind"]), "discord: messages sent: 1.\n");
});

test("a pause asked during a test holds a reminder, and it is told", async () => {
  const headers = { "retry-after": "600" };
  services.trouble("discord", { status: 429, headers });
  await home.fail(["destination", "test", "discord"]);
  const output = await home.fail(["remind"]);
  assert.match(output, /Discord asked to be left alone until .*\d\d:\d\d/);
  assert.deepEqual(received(), { discord: 1, slack: 1 });
});
