import assert from "node:assert/strict";
import { test } from "node:test";
import {
  add,
  destinations,
  event,
  home,
  moodle,
  POSTED,
  secretsInFiles,
  services,
} from "./destination-home.ts";
import { SECRETS } from "./fake-services.ts";
import { leaked } from "./leaks.ts";
import { DAY, HOUR } from "./reminders.ts";

test("each service is added, tried, and removed without a trace", async () => {
  let said = "";
  for (const name of POSTED) {
    const added = await add(name);
    assert.match(added, /title.*course.*date/is, "what leaves is told");
    assert.match(added, new RegExp(`destination test ${name}`));
    assert.deepEqual(services.take(), [], "nothing leaves before it is asked");
    said += added;
  }
  assert.deepEqual(destinations(), ["agents", ...POSTED]);
  assert.deepEqual(secretsInFiles(), []);

  // Each one gets its own message, even when all leave at the same time.
  const tried = POSTED.map((name) => home.run(["destination", "test", name]));
  said += (await Promise.all(tried)).join("\n");
  const hosts = services.take().map(({ host }) => host);
  assert.deepEqual(hosts.sort(), [
    "api.telegram.org",
    "discord.com",
    "graph.facebook.com",
    "hooks.openbot.run",
    "hooks.slack.com",
  ]);
  assert.deepEqual(moodle.requests, [], "an invented reminder needs no Moodle");

  for (const name of POSTED) {
    said += await home.run(["destination", "remove", name]);
  }
  await Promise.all(
    POSTED.map(async (name) => {
      const refused = await home.fail(["destination", "test", name]);
      assert.match(refused, new RegExp(`destination add ${name}`));
    }),
  );
  assert.deepEqual(services.take(), []);
  assert.deepEqual(destinations(), ["agents"]);
  assert.ok(home.isVaultEmpty());
  assert.deepEqual(leaked(SECRETS, said), []);
  // Once more: nothing to remove, which is not an error.
  await home.run(["destination", "remove", "discord"]);
});

test("a reminder reaches its service once, and only what was told leaves", async () => {
  await add("discord");
  await home.run(["settings", "destinations", "discord"]);
  event("TP noté 3", 2 * DAY - HOUR);
  await home.run(["remind"]);
  const [sent, ...others] = services.take();
  assert.deepEqual(others, []);
  assert.match(sent?.body ?? "", /TP noté 3/);
  assert.deepEqual(leaked([...moodle.secrets], JSON.stringify(sent)), []);
  await home.run(["remind"]);
  assert.deepEqual(services.take(), []);
  assert.deepEqual(secretsInFiles(), []);
});

test("signout erases what gave access to every destination", async () => {
  await add("discord");
  await add("openbot");
  assert.ok(!home.isVaultEmpty());
  await home.run(["signout"]);
  assert.ok(home.isVaultEmpty());
  assert.equal(home.file("settings.json"), "");
  await home.fail(["destination", "test", "discord"]);
  assert.deepEqual(services.take(), []);
});
