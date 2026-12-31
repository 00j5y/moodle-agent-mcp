import assert from "node:assert/strict";
import { test } from "node:test";
import { ACCESS } from "./fake-services.ts";
import { HOUR } from "./reminders.ts";
import {
  add,
  BACK,
  change,
  count,
  FAILS,
  home,
  moodle,
  received,
  services,
  watch,
} from "./two-destinations.ts";

// What the user is told when a destination refuses one title.

test("one title that is refused is said, and the others leave", async () => {
  services.dislike("discord", "Viagra");
  add("Viagra \n“offert”", 5 * HOUR);
  const first = await home.fail(["remind"]);
  assert.match(first, /^discord: messages sent: 1\.$/m);
  assert.match(first, /^slack: messages sent: 1\.$/m);
  assert.match(
    first,
    /^discord: refused by the service, so not sent: “Viagra 'offert'” \([^)]*\d\d:\d\d\)\. Discord \(400\) refuses .*destination add discord.* its next reminder, or if it changes\..*destination test discord.*$/m,
  );
  assert.equal(count(first, "refused by"), 1, "Slack took it");
  assert.doesNotMatch(first, /did not leave|Nothing to send/);
  assert.deepEqual(received(), { discord: 3, slack: 1 });

  // Known: told again, but this pass has nothing to do.
  const [english, french] = await Promise.all([
    home.run(["remind"]),
    home.run(["remind"], "", { MOODLE_AGENT_LANG: "fr" }),
  ]);
  assert.match(english, /^discord: refused by the service, [^\n]*\n$/);
  assert.match(
    french,
    /^discord : refusé par le service, donc pas envoyé : “Viagra 'offert'” \([^\n]*Discord \(400\) refuse ce message\. [^\n]*destination test discord[^\n]*\n$/,
  );
  assert.deepEqual(received(), { discord: 0, slack: 0 });

  // What an agent reads has the date, and no text from Moodle.
  const status = await home.run(["status"]);
  assert.match(
    status,
    /discord: refused by the service, so not sent: [^“”]*\d\d:\d\d\. Discord \(400\)/,
  );
  assert.doesNotMatch(status, /Viagra|slack: refused/);
  const inFrench = await home.run(["status"], "", { MOODLE_AGENT_LANG: "fr" });
  assert.match(inFrench, /discord : refusé par le service, donc pas envoyé/);
});

test("a refusal says whether a reminder is still to come", async () => {
  moodle.events.length = 0;
  services.dislike("discord", "Exam");
  const commands = /destination test discord.*remind`?\.$/;
  add("Exam A", 5 * HOUR);
  add("Exam B", 2 * HOUR);
  const lines = (text: string) =>
    text.split("\n").filter((line) => /^discord ?: ref/.test(line));
  const expected = [
    { lang: "en", next: /next reminder/, last: /last reminder planned/ },
    { lang: "fr", next: /prochain rappel/, last: /dernier rappel prévu/ },
  ];
  await home.fail(["remind"]);
  for (const { lang, next, last } of expected) {
    const env = { MOODLE_AGENT_LANG: lang };
    const [later = "", over = "", ...more] = lines(
      await home.run(["remind"], "", env),
    );
    assert.deepEqual(more, []);
    assert.match(later, /“Exam A”/);
    assert.match(later, next);
    assert.match(over, /“Exam B”/);
    assert.match(over, last);
    for (const line of [later, over]) assert.match(line, commands);
    assert.doesNotMatch(later, /Exam B/);
    assert.doesNotMatch(later, last);
    assert.doesNotMatch(over, /Exam A/);
    assert.doesNotMatch(over, next);
    const status = await home.run(["status"], "", env);
    assert.match(status, next);
    assert.match(status, last);
  }
  // As told: the last one leaves once the service takes it again.
  services.dislike("discord", "");
  await home.run(["destination", "test", "discord"]);
  received();
  assert.equal(await home.run(["remind"]), "discord: messages sent: 1.\n");
});

test("a command left open says once what is refused, and goes on", async () => {
  services.dislike("discord", "Viagra");
  await home.run(["remind"]);
  received();
  add("Viagra", 5 * HOUR);
  change(`UPDATE calendar SET attempted_at = attempted_at - ${HOUR}`);
  const output = await watch(8);
  // The first deadline had already left: this one is alone.
  assert.deepEqual(received(), { discord: 1, slack: 1 });
  assert.equal(count(output, "discord: refused by the service"), 1, output);
  assert.match(output, /so not sent: “Viagra” \(/);
  assert.doesNotMatch(output, BACK);
  assert.doesNotMatch(output, /did not leave|problem is over/);
});

test("a refusal does not repair a destination that failed before", async () => {
  moodle.events.length = 0;
  add("Viagra", 5 * HOUR);
  services.dislike("slack", "Viagra");
  services.trouble("discord", FAILS, { status: 400 });
  const output = await watch(5);
  assert.deepEqual(received(), { discord: 2, slack: 1 });
  assert.match(
    output,
    /discord: a message did not leave\. .*discord: refused by the service/s,
  );
  assert.doesNotMatch(output, BACK);
  const status = await home.run(["status"]);
  assert.match(status, /discord: nothing sent yet\..*\(400\)/s);
  assert.doesNotMatch(status, /Failures|\(500\)/, "it has answered since");
});

test("Moodle that answers again does not make a refusal over", async () => {
  moodle.events.length = 0;
  add("Viagra", 5 * HOUR);
  services.dislike("discord", "Viagra");
  await home.fail(["remind"]);
  received();
  // Without any known date, an error of Moodle stops everything.
  change("DELETE FROM event; DELETE FROM calendar");
  const path = "/moodle/calendar/export_execute.php";
  moodle.addFault({ path, status: 503, times: 1 });
  const output = await watch(6);
  assert.doesNotMatch(output, BACK);
  assert.doesNotMatch(output, /problem is over/);
  assert.match(output, /503.*discord: refused by the service/s);
  assert.deepEqual(received(), { discord: 0, slack: 0 });
});

test("a test that passes, or a new setup, gives another try", async () => {
  const answers = Object.values(ACCESS.discord).join("\n");
  moodle.events.length = 0;
  add("Viagra", 5 * HOUR);
  for (const args of [
    ["destination", "test", "discord"],
    ["destination", "add", "discord", "--key-file"],
  ]) {
    services.dislike("discord", "Viagra");
    await home.fail(["remind"]);
    // The service changes its mind, and nobody can know it.
    services.dislike("discord", "");
    received();
    await home.run(["remind"]);
    assert.deepEqual(received(), { discord: 0, slack: 0 });
    await home.run(args, answers);
    received();
    const sent = await home.run(["remind"]);
    assert.equal(sent, "discord: messages sent: 1.\n", args.join(" "));
    assert.equal(await home.run(["remind"]), "Nothing to send for now.\n");
    received();
    change("DELETE FROM told WHERE destination = 'discord'");
  }
});

test("a test that is refused relaunches nothing", async () => {
  moodle.events.length = 0;
  add("Viagra", 5 * HOUR);
  services.dislike("discord", "content");
  await home.fail(["remind"]);
  const tried = await home.fail(["destination", "test", "discord"]);
  assert.match(tried, /Discord \(400\) refuses/);
  assert.doesNotMatch(tried, /sent/);
  received();
  assert.match(await home.run(["remind"]), /discord: refused by the service/);
  assert.deepEqual(received(), { discord: 0, slack: 0 });
});
