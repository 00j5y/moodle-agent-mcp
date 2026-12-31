import assert from "node:assert/strict";
import { test } from "node:test";
import { add, age, event, home, services } from "./destination-home.ts";
import { IMPATIENT, preloaded } from "./fast-clock.ts";
import { DAY } from "./reminders.ts";

test("a service that asks for a pause is left alone, even by a test", async () => {
  await add("slack");
  await add("telegram");
  event("TP1", DAY);
  await home.run(["settings", "destinations", "slack", "telegram"]);
  const headers = { "retry-after": "600" };
  services.trouble("slack", { status: 429, headers });
  const first = await home.fail(["remind"]);
  assert.match(first, /Slack/);
  const hosts = services.take().map(({ host }) => host);
  assert.deepEqual(hosts.sort(), ["api.telegram.org", "hooks.slack.com"]);

  const left = await home.fail(["destination", "test", "slack"]);
  assert.match(left, /\d\d:\d\d/, "until when is told");
  age();
  await home.fail(["remind"]);
  assert.deepEqual(services.take(), []);
  // The pause of one is not the pause of another.
  await home.run(["destination", "test", "telegram"]);
  assert.equal(services.take().length, 1);

  // A pause asked during a test counts for the reminders too.
  services.trouble("telegram", { status: 429, headers });
  await home.fail(["destination", "test", "telegram"]);
  await home.fail(["destination", "test", "telegram"]);
  assert.equal(services.take().length, 1);
});

test("a service that does not answer is named, with what to do", async () => {
  await add("slack");
  event("TP1", DAY);
  await home.run(["settings", "destinations", "slack"]);
  home.env.NODE_OPTIONS += ` ${preloaded(IMPATIENT)}`;
  const inFrench = { MOODLE_AGENT_LANG: "fr" };
  const slow = async (command: string[], env = {}) => {
    services.trouble("slack", "hangs");
    return home.fail(command, "", env);
  };
  const testing = ["destination", "test", "slack"];
  const english =
    /Slack took too long to answer\. Check the Internet connection\..* try again later\.$/m;
  const french =
    /Slack a mis trop de temps à répondre\. Vérifier la connexion à Internet\..* réessayer plus tard\.$/m;
  assert.match(await slow(testing), english);
  assert.match(await slow(testing, inFrench), french);
  const reminded = await slow(["remind"], inFrench);
  assert.match(reminded, /^slack : un message n'est pas parti\./m);
  assert.match(reminded, french);
  assert.match(await home.run(["status"]), english);
});

test("once corrected, a destination gets what it had refused", async () => {
  await add("discord");
  await home.run(["settings", "destinations", "discord"]);
  event("TP1", DAY);
  services.trouble("discord", { status: 404, body: { code: 10015 } });
  const refused = await home.fail(["remind"]);
  assert.match(refused, /destination add discord/);
  assert.equal(services.take().length, 1);
  // Discord asks not to use such an address again.
  age();
  await home.fail(["remind"]);
  assert.deepEqual(services.take(), []);
  await add("discord");
  await home.run(["remind"]);
  assert.match(services.take()[0]?.body ?? "", /TP1/);
});
