import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { Home } from "./agent.ts";
import { FakeMail } from "./fake-mail.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { ACCESS, FakeServices, type Posted, SECRETS } from "./fake-services.ts";
import { IMPATIENT, preloaded } from "./fast-clock.ts";
import { leaked } from "./leaks.ts";
import { DAY, HOUR } from "./reminders.ts";

const POSTED = Object.keys(ACCESS) as Posted[];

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
});

afterEach(async () => {
  await services.close();
  await moodle.close();
  home.remove();
});

function answersFor(name: Posted): string {
  return Object.values(ACCESS[name]).join("\n");
}

function add(name: Posted): Promise<string> {
  return home.run(["destination", "add", name, "--key-file"], answersFor(name));
}

/** What anybody who opens the files of the user would find. */
function secretsInFiles(): string[] {
  const written = home.files().map((path) => readFileSync(path, "latin1"));
  return leaked([...SECRETS, ...moodle.secrets], written.join("\n"));
}

function destinations(): string[] {
  return JSON.parse(readFileSync(home.file("settings.json"), "utf8"))
    .destinations;
}

function event(summary: string, inMs: number): void {
  moodle.events.push({
    id: moodle.events.length + 1,
    summary,
    description: "",
    start: new Date(Date.now() + inMs),
    modified: new Date(),
  });
}

/** As if the last reading was old enough for another one. */
function age(): void {
  const db = new DatabaseSync(home.file("calendar.db"));
  db.exec(`UPDATE calendar SET attempted_at = attempted_at - ${HOUR}`);
  db.close();
}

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

test("mail is set up and tried in the same way", async () => {
  const server = await FakeMail.start();
  try {
    const password = "un mot de passe d'application";
    server.login = { user: "camille@example.org", password };
    const authority = join(home.folder, "authority.pem");
    writeFileSync(authority, server.certificate.cert);
    // The two empty answers stand for what is usual.
    const answers = [
      `localhost:${server.port}`,
      "camille@example.org",
      "",
      password,
      "",
    ];
    const added = await home.run(
      ["destination", "add", "mail", "--key-file"],
      `${answers.join("\n")}\n`,
    );
    const env = { NODE_EXTRA_CA_CERTS: authority };
    const tried = await home.run(["destination", "test", "mail"], "", env);
    assert.equal(server.messages.length, 1);
    // Without the authority, nobody vouches for this server.
    const refused = await home.fail(["destination", "test", "mail"]);
    assert.match(refused, /safe connection.*destination add mail/s);
    const written = home.files().map((path) => readFileSync(path, "latin1"));
    const secrets = [password, "camille@example.org"];
    assert.deepEqual(
      leaked(secrets, added + tried + refused + written.join("\n")),
      [],
    );
  } finally {
    await server.close();
  }
});

test("a mail server that refuses the sender loses no reminder", async () => {
  const server = await FakeMail.start();
  try {
    server.login = { user: "camille@example.org", password: "un mot de passe" };
    const authority = join(home.folder, "authority.pem");
    writeFileSync(authority, server.certificate.cert);
    home.env.NODE_EXTRA_CA_CERTS = authority;
    const { user, password } = server.login;
    const answers = [`localhost:${server.port}`, user, "", password, ""];
    const setUp = () =>
      home.run(
        ["destination", "add", "mail", "--key-file"],
        `${answers.join("\n")}\n`,
      );
    await setUp();
    await home.run(["settings", "destinations", "mail"]);
    event("TP1", 2 * DAY - HOUR);
    event("TP2", 2 * DAY - HOUR);

    for (const repair of [
      setUp,
      () => home.run(["destination", "test", "mail"]),
    ]) {
      server.troubles.MAIL = `553 ${user} is not yours`;
      const refused = await home.fail(["remind"]);
      assert.match(refused, /^mail: refused by the service.*“TP1”.*“TP2”/m);
      assert.match(refused, /\(553\).*destination add mail/);
      assert.deepEqual(leaked([user, password], refused), []);
      assert.doesNotMatch(refused, /messages sent/);
      await home.fail(["destination", "test", "mail"]);
      delete server.troubles.MAIL;
      assert.match(await home.run(["remind"]), /^mail: refused/);
      assert.deepEqual(server.messages, []);
      await repair();
      server.messages.length = 0;
      assert.equal(await home.run(["remind"]), "mail: messages sent: 1.\n");
      const [, body = ""] = server.messages.join().split("\r\n\r\n");
      assert.match(Buffer.from(body, "base64").toString(), /“TP1”.*“TP2”/s);
      server.messages.length = 0;
      const db = new DatabaseSync(home.file("calendar.db"));
      db.exec("DELETE FROM told");
      db.close();
    }
  } finally {
    await server.close();
  }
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
