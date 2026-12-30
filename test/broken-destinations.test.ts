import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { ACCESS, FakeServices, type Trouble } from "./fake-services.ts";
import { fastClock, preloaded } from "./fast-clock.ts";
import { HOUR } from "./reminders.ts";

// What the user is told when one destination out of two does not work.

const FAILS: Trouble = { status: 500 };
const REFUSES: Trouble = { status: 404, body: { code: 10015 } };
const BACK = /work again|fonctionnent de nouveau/;

let home: Home;
let moodle: FakeMoodle;
let services: FakeServices;

beforeEach(async () => {
  home = new Home();
  moodle = await startFakeMoodle();
  moodle.events.length = 0;
  services = await FakeServices.start();
  Object.assign(home.env, services.env, {
    MOODLE_AGENT_CALENDAR_URL: moodle.calendarUrl,
  });
  for (const name of ["discord", "slack"] as const) {
    const answers = Object.values(ACCESS[name]).join("\n");
    await home.run(["destination", "add", name, "--key-file"], answers);
  }
  add("TP1", 5 * HOUR);
});

afterEach(async () => {
  await services.close();
  await moodle.close();
  home.remove();
});

function add(summary: string, inMs: number): void {
  moodle.events.push({
    id: moodle.events.length + 1,
    summary,
    description: "",
    start: new Date(Date.now() + inMs),
    modified: new Date(),
  });
}

function change(sql: string): void {
  const db = new DatabaseSync(home.file("calendar.db"));
  db.exec(sql);
  db.close();
}

/** The command left open for so many passes of 5 minutes. */
function watch(passes: number, env = {}): Promise<string> {
  return home.run(["watch"], "", {
    NODE_OPTIONS: `${services.env.NODE_OPTIONS} ${preloaded(fastClock(passes))}`,
    ...env,
  });
}

/** How many messages reached each service, whatever it answered. */
function received(): Record<string, number> {
  const hosts = services.take().map(({ host }) => host);
  const count = (host: string) => hosts.filter((it) => it === host).length;
  return { discord: count("discord.com"), slack: count("hooks.slack.com") };
}

function count(text: string, part: string | RegExp): number {
  return text.split(part).length - 1;
}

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
