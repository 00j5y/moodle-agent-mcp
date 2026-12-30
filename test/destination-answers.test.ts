import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { afterEach, beforeEach, test } from "node:test";
import { serviceNamed } from "../src/destinations.ts";
import type { FieldName } from "../src/service.ts";
import { cli, Home } from "./agent.ts";
import { ACCESS, FakeServices, SECRETS } from "./fake-services.ts";
import { leaked } from "./leaks.ts";

let home: Home;
let services: FakeServices;

beforeEach(async () => {
  home = new Home();
  services = await FakeServices.start();
  Object.assign(home.env, services.env);
});

afterEach(async () => {
  await services.close();
  home.remove();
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
  assert.ok(home.isVaultEmpty());
  // A wrong answer does not erase the right one given before.
  await home.run(command("discord"), ACCESS.discord.discordWebhook);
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
