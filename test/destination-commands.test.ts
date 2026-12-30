import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { serviceNamed } from "../src/destinations.ts";
import type { FieldName } from "../src/service.ts";
import { cli, Home } from "./agent.ts";
import { FakeMail } from "./fake-mail.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { ACCESS, FakeServices, type Posted, SECRETS } from "./fake-services.ts";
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

/** The file itself stays: other programs may be waiting for their turn. */
function isVaultEmpty(): boolean {
  const db = new DatabaseSync(home.file("vault.db"));
  try {
    const { rows } = db.prepare("SELECT count(*) AS rows FROM vault").get() as {
      rows: number;
    };
    return rows === 0 && home.file("vault.key") === "";
  } finally {
    db.close();
  }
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
  assert.ok(isVaultEmpty());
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
  await home.try(["remind"]);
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
  await home.try(["remind"]);
  assert.deepEqual(services.take(), []);
  await add("discord");
  await home.run(["remind"]);
  assert.match(services.take()[0]?.body ?? "", /TP1/);
});

test("what cannot be right is refused, and nothing is kept", async () => {
  const command = (name: string) => ["destination", "add", name, "--key-file"];
  const [webhook = "", secret = ""] = Object.values(ACCESS.openbot);
  const cases: [string, string, RegExp][] = [
    ["openbot", "", /Nothing was given/],
    ["openbot", `${webhook}\n${secret}\nmore`, /Nothing was given, or far/],
    ["openbot", webhook, /whsec_/],
    ["openbot", `${secret}\n${webhook}`, /hooks\.openbot\.run/],
    ["discord", ACCESS.slack.slackWebhook, /discord\.com/],
    ["discord", "x".repeat(20_000), /Nothing was given, or far/],
  ];
  await Promise.all(
    cases.map(async ([name, input, expected]) => {
      const said = await home.fail(command(name), input);
      assert.match(said, expected);
      assert.deepEqual(leaked(SECRETS, said), []);
    }),
  );
  assert.equal(home.file("settings.json"), "");
  assert.ok(isVaultEmpty());
  // A wrong answer does not erase the right one given before.
  await add("discord");
  await home.fail(command("discord"), "https://example.org/");
  await home.run(["destination", "test", "discord"]);
});

test("a secret typed in the command is refused, not repeated", async () => {
  const { discordWebhook } = ACCESS.discord;
  const { telegramToken } = ACCESS.telegram;
  const refused = async (args: string[], expected: RegExp) => {
    const said = await home.fail(["destination", ...args]);
    assert.match(said, expected);
    assert.deepEqual(leaked(SECRETS, said), []);
  };
  const isSecret = /must not be typed in the command/;
  const isUnclear = /not understood/;
  const names = /discord, mail, slack, telegram, whatsapp, openbot/;
  await Promise.all([
    refused(["add", "discord", discordWebhook], isSecret),
    refused(["add", discordWebhook], isSecret),
    refused([discordWebhook], isSecret),
    refused(["add", "telegram", telegramToken], isSecret),
    refused(["test", telegramToken], isSecret),
    refused([], isUnclear),
    refused(["add"], isUnclear),
    refused(["send", "discord"], isUnclear),
    refused(["add", ""], isUnclear),
    refused(["add", "teams"], names),
    refused(["add", "agents"], names),
    refused(["add", "constructor"], names),
    refused(["add", "terminal"], /discord/),
  ]);
  assert.match(
    await home.run(["destination", "test", "terminal"]),
    /Invented example/,
  );
  assert.deepEqual(home.files(), []);
});

test("signout erases what gave access to every destination", async () => {
  await add("discord");
  await add("openbot");
  assert.ok(!isVaultEmpty());
  await home.run(["signout"]);
  assert.ok(isVaultEmpty());
  assert.equal(home.file("settings.json"), "");
  await home.fail(["destination", "test", "discord"]);
  assert.deepEqual(services.take(), []);
});

test("each answer is put in one form, or refused", () => {
  const token = "a-B_".repeat(17);
  const hook = (start: string) => `${start}/webhooks/123/${token}`;
  const discord = hook("https://discord.com/api");
  const cases: [string, FieldName, [string, string | null][]][] = [
    [
      "discord",
      "discordWebhook",
      [
        [discord, discord],
        [hook("https://discordapp.com/api"), discord],
        [hook("https://ptb.discord.com/api"), discord],
        [
          hook("https://canary.discord.com/api/v10"),
          hook("https://discord.com/api/v10"),
        ],
        [hook("http://discord.com/api"), null],
        [hook("https://discord.com.example.org/api"), null],
        [hook("https://discord.com@example.org/api"), null],
        [hook("https://example.org/https://discord.com/api"), null],
        [`${discord}/slack`, null],
        [`${discord}?thread_id=1`, null],
        [`${discord}/../../../users/@me`, null],
        [`${discord}\nx`, null],
      ],
    ],
    [
      "slack",
      "slackWebhook",
      [
        ["https://hooks.slack.com/services/T1/B1/abc", "="],
        ["https://hooks.slack.com:444/services/T1/B1/abc", null],
        ["https://hooks.slack.com/services/T1/../abc", null],
        ["https://hooks.slack.com/workflows/T1/B1/abc", null],
      ],
    ],
    [
      "openbot",
      "openbotWebhook",
      [
        ["https://hooks.openbot.run/v1/webhooks/abc-1", "="],
        ["https://hooks.openbot.run/v1/webhooks/../abc", null],
        ["https://openbot.run/v1/webhooks/abc", null],
      ],
    ],
    [
      "telegram",
      "telegramChat",
      [
        ["-1001234567890", "="],
        ["@moodle", null],
        ["0", null],
      ],
    ],
    [
      "telegram",
      "telegramToken",
      [
        [`12:${token}`, "="],
        [`12:${token}/../x`, null],
        [`bot12:${token}`, null],
      ],
    ],
    [
      "whatsapp",
      "whatsappRecipient",
      [
        ["+33 6 39 98 00 00", "33639980000"],
        ["+1 (555) 010-9999", "15550109999"],
        ["33639980000", "33639980000"],
        ["06 39 98 00 00", null],
        ["0033639980000", null],
        ["camille", null],
      ],
    ],
    [
      "whatsapp",
      "whatsappSender",
      [
        ["100200300400", "="],
        ["+33 6 39 98 00 00", null],
        ["../me", null],
      ],
    ],
    [
      "mail",
      "mailServer",
      [
        ["smtp.example.org", "smtp.example.org:465"],
        ["SMTP.example.org:587", "smtp.example.org:587"],
        ["smtp.example.org:0", null],
        ["smtp.example.org:70000", null],
        ["smtp://smtp.example.org", null],
        ["smtp.example.org/x", null],
      ],
    ],
    [
      "mail",
      "mailFrom",
      [
        ["camille+moodle@example.org", "="],
        ["camille", null],
        ["a@example.org,b@example.org", null],
        ["a@example.org>\r\nRCPT TO:<b@example.org", null],
        ["", null],
      ],
    ],
    ["mail", "mailTo", [["", ""]]],
    [
      "mail",
      "mailPassword",
      [
        ["abcd efgh", "="],
        ["", null],
      ],
    ],
  ];
  for (const [service, field, forms] of cases) {
    const { accept } =
      serviceNamed(service)?.fields.find(({ name }) => name === field) ?? {};
    assert.ok(accept, field);
    for (const [given, kept] of forms) {
      assert.equal(accept(given), kept === "=" ? given : kept, given);
    }
  }
});

test("in a terminal, only what is not secret is shown", {
  skip: process.platform !== "linux" && "needs the `script` command of Linux",
}, async () => {
  const { telegramToken, telegramChat } = ACCESS.telegram;
  const command = [process.execPath, cli, "destination", "add", "telegram"]
    .concat("--key-file")
    .map((arg) => `'${arg}'`)
    .join(" ");
  const child = execFile("script", ["-qec", command, "/dev/null"], {
    env: { ...home.env, PATH: process.env.PATH },
    timeout: 60_000,
  });
  let screen = "";
  // The first token is refused and asked again.
  const answers = ["123:short", telegramToken, telegramChat];
  const questions = ["stays hidden", "stays hidden", "-100123456789"];
  let seen = 0;
  child.stdout?.on("data", (text) => {
    screen += text;
    const at = screen.indexOf(questions[0] ?? "\0", seen);
    // The whole question, up to the place where the answer is typed.
    const end = at < 0 ? -1 : screen.indexOf(": ", at);
    if (end < 0) return;
    seen = end;
    questions.shift();
    child.stdin?.write(`${answers.shift()}\r`);
  });
  await new Promise((done) => child.on("close", done));
  assert.deepEqual(answers, [], screen);
  assert.match(screen, /Saved, encrypted/);
  assert.deepEqual(leaked([telegramToken, "123:short"], screen), []);
  assert.ok(screen.includes(telegramChat), "what is not secret can be read");
  await home.run(["destination", "test", "telegram"]);
  assert.equal(services.take().length, 1);
});
