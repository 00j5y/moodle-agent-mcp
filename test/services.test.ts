import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { type Destination, destinationsFor } from "../src/destinations.ts";
import { sendInTime } from "../src/engine.ts";
import { messagesFor } from "../src/messages.ts";
import { Problem, type ProblemCode } from "../src/problem.ts";
import type { Message } from "../src/reminder-message.ts";
import { explain } from "../src/status.ts";
import { certificateFor } from "./certificate.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import {
  ACCESS,
  type Answer,
  FakeServices,
  type Posted,
  type Received,
  SECRETS,
  type Trouble,
} from "./fake-services.ts";
import { leaked } from "./leaks.ts";
import {
  DAY,
  Inbox,
  MINUTE,
  pass as passOf,
  type Setting,
} from "./reminders.ts";
import { LIMIT_MS, type Limits, withLimit } from "./send-limit.ts";

const POSTED = Object.keys(ACCESS) as Posted[];
const HOSTS = {
  discord: "discord.com",
  slack: "hooks.slack.com",
  telegram: "api.telegram.org",
  whatsapp: "graph.facebook.com",
  openbot: "hooks.openbot.run",
} satisfies Record<Posted, string>;

const MESSAGE: Message = {
  id: "ab".repeat(32),
  title: "1 Moodle reminder",
  items: [
    {
      title: "TP1",
      course: "Réseaux",
      about: "In 2 days",
      when: "Wednesday, 12 May 2027 at 14:00",
      before: "",
      doubt: "",
    },
  ],
  notes: ["A note."],
};

const systemFetch = globalThis.fetch;
let services: FakeServices;
let access: Partial<Record<string, Record<string, string>>>;

beforeEach(async () => {
  services = await FakeServices.start();
  access = structuredClone(ACCESS);
});

afterEach(() => services.close());

/** As the engine gets them, with what is in the vault of the user. */
function to(...names: Posted[]): Destination[] {
  return destinationsFor(names, {
    read: async () => ({ destinations: access as never }),
  });
}

function send(name: Posted, message = MESSAGE, timeoutMs = 10_000) {
  const [destination] = to(name);
  return sendInTime(destination as Destination, message, timeoutMs);
}

async function problemOf(name: Posted, timeoutMs?: number): Promise<Problem> {
  try {
    await send(name, MESSAGE, timeoutMs);
  } catch (error) {
    assert.ok(error instanceof Problem, `${error}`);
    return error;
  }
  throw new Error(`${name} accepted the message`);
}

function bodyOf(received: Received | undefined) {
  return JSON.parse(received?.body ?? "null");
}

test("each service gets the reminder at its own address, in its format", async () => {
  const text = "“TP1” · “Réseaux”\nIn 2 days · Wednesday, 12 May 2027 at 14:00";
  const inCode =
    "`TP1` · `Réseaux`\nIn 2 days · Wednesday, 12 May 2027 at 14:00";
  const title = "1 Moodle reminder";
  const section = (text: string) => ({
    type: "section",
    text: { type: "plain_text", text, emoji: false },
  });
  const { discord, slack, telegram, whatsapp, openbot } = ACCESS;
  const expected: Record<Posted, [string, object]> = {
    discord: [
      `${discord.discordWebhook}?wait=true`,
      {
        content: `${title}\n\n${inCode}\n\nA note.`,
        allowed_mentions: { parse: [] },
        flags: 4,
      },
    ],
    slack: [
      slack.slackWebhook,
      { text: title, blocks: [title, text, "A note."].map(section) },
    ],
    telegram: [
      `https://api.telegram.org/bot${telegram.telegramToken}/sendMessage`,
      {
        chat_id: "778899001",
        text: `${title}\n\n${inCode.replaceAll("`", "")}\n\nA note.`,
        entities: [
          { type: "code", offset: 19, length: 3 },
          { type: "code", offset: 25, length: 7 },
        ],
        link_preview_options: { is_disabled: true },
      },
    ],
    whatsapp: [
      "https://graph.facebook.com/v27.0/100200300400/messages",
      {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: "33639980000",
        type: "template",
        template: {
          name: "moodle_reminder",
          language: { code: "en" },
          components: [
            {
              type: "body",
              parameters: [
                {
                  type: "text",
                  text: `${title} | ${text.replace("\n", " · ")} | A note.`,
                },
              ],
            },
          ],
        },
      },
    ],
    openbot: [
      openbot.openbotWebhook,
      {
        type: "moodle.reminders",
        data: { title, reminders: MESSAGE.items, notes: MESSAGE.notes },
      },
    ],
  };
  for (const name of POSTED) {
    await send(name);
    const [received, ...others] = services.take();
    assert.deepEqual(others, [], name);
    const [address, body] = expected[name];
    assert.equal(`https://${received?.host}${received?.path}`, address);
    assert.deepEqual(bodyOf(received), body, name);
    const { headers, method } = received ?? { headers: {} };
    assert.equal(method, "POST");
    assert.equal(headers["content-type"], "application/json");
    assert.equal(headers.connection, "close");
    assert.equal(headers.cookie, undefined);
    assert.equal(
      headers.authorization,
      name === "whatsapp" ? `Bearer ${whatsapp.whatsappToken}` : undefined,
    );
  }
});

/** What is refused, how the service says it, and what the user reads. */
const REFUSALS: [Posted, Trouble, ProblemCode, RegExp][] = [
  [
    "discord",
    { status: 404, body: { message: "Unknown Webhook", code: 10015 } },
    "destinationRefused",
    /^Discord \(404\) does not accept.* destination add discord$/,
  ],
  [
    "discord",
    { status: 400, body: { code: 50006 } },
    "messageRefused",
    /^Discord \(400\) refuses this message/,
  ],
  [
    "slack",
    { status: 404, body: "no_active_hooks" },
    "destinationRefused",
    /^Slack \(404\) does not accept.* destination add slack$/,
  ],
  [
    "slack",
    { status: 410, body: "channel_is_archived" },
    "destinationRefused",
    /^Slack \(410\)/,
  ],
  [
    "slack",
    { status: 400, body: "user_not_found" },
    "destinationRefused",
    /^Slack \(400\)/,
  ],
  [
    "slack",
    { status: 400, body: "invalid_blocks" },
    "messageRefused",
    /^Slack \(400\) refuses this message/,
  ],
  // An answer that Slack would not give: something else is in between.
  ["slack", { status: 200, body: "<html>" }, "serviceFailed", /^Slack \(200\)/],
  [
    "telegram",
    { status: 401, body: { ok: false, description: "Unauthorized" } },
    "destinationRefused",
    /^Telegram \(401\) does not accept.* destination add telegram$/,
  ],
  [
    "telegram",
    {
      status: 403,
      body: {
        ok: false,
        description: "Forbidden: bot was blocked by the user",
      },
    },
    "recipientRefused",
    /^Telegram \(403\) cannot deliver.* Write to the bot first/,
  ],
  [
    "telegram",
    {
      status: 400,
      body: { ok: false, description: "Bad Request: chat not found" },
    },
    "recipientRefused",
    /^Telegram \(400\) cannot deliver/,
  ],
  [
    "telegram",
    {
      status: 400,
      body: { ok: false, description: "Bad Request: message is too long" },
    },
    "messageRefused",
    /^Telegram \(400\) refuses this message/,
  ],
  [
    "telegram",
    { status: 200, body: { ok: false } },
    "serviceFailed",
    /^Telegram \(200\)/,
  ],
  [
    "whatsapp",
    { status: 401, body: { error: { code: 190 } } },
    "destinationRefused",
    /^WhatsApp \(190\) does not accept.* destination add whatsapp$/,
  ],
  [
    "whatsapp",
    { status: 403, body: { error: { code: 200 } } },
    "destinationRefused",
    /^WhatsApp \(200\)/,
  ],
  [
    "whatsapp",
    { status: 400, body: { error: { code: 131030 } } },
    "recipientRefused",
    /^WhatsApp \(131030\) cannot deliver.* destination add whatsapp$/,
  ],
  [
    "whatsapp",
    { status: 404, body: { error: { code: 132001 } } },
    "templateRefused",
    /^WhatsApp \(132001\) refuses the template.*approved by Meta/,
  ],
  [
    "whatsapp",
    { status: 400, body: { error: { code: 131000 } } },
    "serviceFailed",
    /^WhatsApp \(131000\) has a problem for now/,
  ],
  [
    "whatsapp",
    { status: 400, body: { error: { code: 100 } } },
    "messageRefused",
    /^WhatsApp \(400\) refuses this message/,
  ],
  [
    "openbot",
    { status: 401 },
    "destinationRefused",
    /^OpenBot \(401\) does not accept.*clock.* destination add openbot$/,
  ],
  [
    "openbot",
    { status: 413 },
    "messageRefused",
    /^OpenBot \(413\) refuses this message/,
  ],
  [
    "openbot",
    { status: 503 },
    "serviceFailed",
    /^OpenBot \(503\) has a problem.*may be off/,
  ],
];

test("a refusal says what to do, in both languages, without any secret", async () => {
  // Some services repeat what they were given.
  const quoting = (trouble: Trouble): Trouble => ({
    ...(trouble as Answer),
    headers: { "x-quoted": SECRETS.join(" ") },
  });
  for (const [name, trouble, code, text] of REFUSALS) {
    services.trouble(name, quoting(trouble));
    const problem = await problemOf(name);
    assert.equal(problem.code, code, `${name} ${JSON.stringify(trouble)}`);
    const english = explain(messagesFor("en", String), problem);
    const french = explain(messagesFor("fr", String), problem);
    assert.match(english, text);
    assert.notEqual(french, english);
    const said = `${english}${french}${problem.stack}${problem.cause}`;
    assert.deepEqual(leaked(SECRETS, said), [], name);
    assert.equal(services.take().length, 1, "never sent twice by itself");
  }
});

test("a token that is replaced is refused by each service", async () => {
  const wrong = (text: string) =>
    text.replace(/[0-9a-f]{8}$/, (end) =>
      (end === "00000000" ? "1" : "0").repeat(8),
    );
  for (const name of POSTED) {
    const values = access[name] ?? {};
    for (const field of Object.keys(values)) {
      if (/Webhook|Token|Secret/.test(field)) {
        values[field] = wrong(values[field] ?? "");
      }
    }
    const { code } = await problemOf(name);
    assert.equal(code, "destinationRefused", name);
  }
});

test("the wait that a service asks for is known, however it is written", async () => {
  const asked: [Posted, Answer, number][] = [
    [
      "discord",
      { status: 429, body: { retry_after: 1.337, global: false } },
      1337,
    ],
    ["discord", { status: 429, headers: { "retry-after": "65" } }, 65_000],
    ["slack", { status: 429, headers: { "retry-after": "30" } }, 30_000],
    [
      "telegram",
      {
        status: 429,
        body: { ok: false, parameters: { retry_after: 35 } },
      },
      35_000,
    ],
    ["openbot", { status: 429 }, 0],
    ["openbot", { status: 429, headers: { "retry-after": "soon" } }, 0],
    ["openbot", { status: 429, headers: { "retry-after": "-5" } }, 0],
    ["whatsapp", { status: 429, body: { error: { code: 130429 } } }, 0],
    [
      "whatsapp",
      {
        status: 400,
        body: { error: { code: 131056 } },
        headers: { "retry-after": "20" },
      },
      20_000,
    ],
  ];
  for (const [name, trouble, waitMs] of asked) {
    services.trouble(name, trouble);
    const problem = await problemOf(name);
    assert.equal(problem.code, "destinationBusy", name);
    assert.equal(problem.waitMs, waitMs, name);
  }
});

test("the pause is exactly the one that a service asks for", async (t) => {
  // As a date, `Date.parse` reads 45 as the year 2045, and 3600 as a year too.
  const now = Date.parse("2027-10-20T07:28:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const asked: [string, number][] = [
    ["1", 1000],
    ["32", 32_000],
    ["45", 45_000],
    ["49", 49_000],
    ["2027", 2_027_000],
    ["2050", 2_050_000],
    ["3600", 3_600_000],
    ["86400", DAY],
    ["Wed, 20 Oct 2027 07:29:30 GMT", 90_000],
    ["Thu, 21 Oct 2027 07:28:00 GMT", DAY],
    ["Tue, 19 Oct 2027 07:28:00 GMT", 0],
    ["Wed, 99 Oct 2027 07:28:00 GMT", 0],
    ["2050-01-01", 0],
    ["45 minutes", 0],
    ["in 2050", 0],
    ["-45", 0],
    ["0x2D", 0],
    ["9".repeat(400), 0],
  ];
  for (const name of POSTED) {
    for (const status of [429, 503]) {
      for (const [header, waitMs] of asked) {
        const headers = { "retry-after": header };
        services.trouble(name, { status, headers });
        const problem = await problemOf(name);
        assert.equal(problem.waitMs, waitMs, `${name} ${status} ${header}`);
      }
    }
  }
});

test("a reminder leaves as soon as the pause of its service is over", async () => {
  for (const [header, waitMs] of [
    // Never less than the wait after a failure.
    ["45", MINUTE],
    ["600", 10 * MINUTE],
    ["3600", 60 * MINUTE],
  ] as const) {
    await withMoodle(async (moodle, { file, calendarUrl }) => {
      let now = moodle.now().getTime();
      const setting = { file, calendarUrl, now: () => now };
      add(moodle, "TP1");
      services.trouble("slack", {
        status: 429,
        headers: { "retry-after": header },
      });
      const sentAfter = async (wait: number) => {
        now += wait;
        const [report] = await passOf(setting, to("slack"));
        return report?.sent;
      };
      assert.equal(await sentAfter(0), 0);
      assert.equal(await sentAfter(waitMs - 1), 0, `${header}: too early`);
      assert.equal(await sentAfter(1), 1, `${header}: too late`);
    });
  }
});

test("a service that is slow or cut does not hold the message for ever", async () => {
  for (const name of POSTED) {
    services.trouble(name, "hangs", "cuts", "cuts midway");
  }
  const late = await withLimit(
    () => services.received.length === POSTED.length,
    () => Promise.all(POSTED.map((name) => problemOf(name, LIMIT_MS))),
  );
  assert.deepEqual(
    late.map(({ code, detail }) => [code, detail]),
    POSTED.map((name) => ["sendTimeout", name]),
  );
  await Promise.all(
    POSTED.map(async (name) => {
      for (const how of ["cut", "cut midway"]) {
        const problem = await problemOf(name);
        assert.equal(problem.code, "serviceUnreachable", `${name} ${how}`);
        const said = explain(messagesFor("en", String), problem);
        assert.match(said, /cannot be reached/);
        assert.deepEqual(leaked(SECRETS, `${said}${problem.stack}`), []);
      }
    }),
  );
  const slow = services.received.filter(({ gaveUp }) => gaveUp);
  assert.equal(slow.length, POSTED.length, "nothing is left open");
});

test("a service that cannot prove who it is gets nothing", async () => {
  const { fetch } = globalThis;
  let received = 0;
  const server = createServer(certificateFor("localhost"), (_, res) => {
    received++;
    res.end("ok");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  globalThis.fetch = (input, init) =>
    systemFetch(
      `https://localhost:${port}${new URL(`${input}`).pathname}`,
      init,
    );
  try {
    for (const name of POSTED) {
      const problem = await problemOf(name);
      assert.deepEqual(
        [problem.code, problem.detail],
        ["serviceNotProven", `${name} DEPTH_ZERO_SELF_SIGNED_CERT`],
      );
    }
  } finally {
    globalThis.fetch = fetch;
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
  assert.equal(received, 0);
});

test("what to do depends on why a service cannot be reached", async (t) => {
  let code = "";
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", { cause: { code } });
  });
  const said = async (language: string) =>
    explain(messagesFor(language, String), await problemOf("slack"));
  for (code of [
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "CERT_HAS_EXPIRED",
    "CERT_NOT_YET_VALID",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "ERR_SSL_WRONG_VERSION_NUMBER",
  ]) {
    const [english, french] = [await said("en"), await said("fr")];
    assert.ok(english.startsWith(`Slack (${code}) `), english);
    assert.match(
      english,
      /date and the time of this computer.*network.*schools/,
    );
    assert.ok(french.startsWith(`Slack (${code}) `), french);
    assert.match(french, /date et l'heure de cet ordinateur.*réseau.*écoles/);
    assert.doesNotMatch(`${english}${french}`, /Internet/);
  }
  for (code of ["ENOTFOUND", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]) {
    assert.match(await said("en"), /cannot be reached.*Internet connection/);
    assert.match(await said("fr"), /injoignable.*connexion à Internet/);
  }
});

test("a service cannot send the message elsewhere", async () => {
  for (const name of POSTED) {
    for (const status of [301, 302, 303, 307, 308]) {
      const location = `${services.origin}/elsewhere.example.org/`;
      services.trouble(name, { status, headers: { location } });
      assert.equal((await problemOf(name)).code, "serviceRedirected");
    }
  }
  assert.deepEqual(
    [...new Set(services.take().map(({ host }) => host))],
    Object.values(HOSTS),
  );
});

test("what was kept is checked again before anything leaves", async () => {
  for (const [name, field, value] of [
    [
      "discord",
      "discordWebhook",
      "https://discord.com.example.org/api/webhooks/1/a",
    ],
    ["slack", "slackWebhook", "http://hooks.slack.com/services/a/b/c"],
    ["telegram", "telegramToken", "1:../../../etc"],
    ["whatsapp", "whatsappSender", "me/../1"],
    ["whatsapp", "whatsappToken", ""],
    ["openbot", "openbotWebhook", "https://hooks.openbot.run/v1/webhooks/a?b"],
  ] as const) {
    access = structuredClone(ACCESS);
    const values = access[name] ?? {};
    values[field] = value;
    const problem = await problemOf(name);
    assert.equal(problem.code, "destinationNotSet");
    assert.match(
      explain(messagesFor("en", String), problem),
      /not set up on this computer.* destination add \w+$/,
    );
  }
  access = {};
  assert.equal((await problemOf("discord")).code, "destinationNotSet");
  assert.deepEqual(services.received, []);
});

/** With dates read from Moodle, as users have them. */
async function withMoodle(
  run: (moodle: FakeMoodle, setting: Setting) => Promise<void>,
): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-"));
  const start = Date.now();
  let skipped = 0;
  const now = () => start + skipped;
  const moodle = await startFakeMoodle({ now: () => new Date(now()) });
  moodle.events.length = 0;
  const { calendarUrl } = moodle;
  const file = join(folder, "calendar.db");
  try {
    await run(moodle, {
      file,
      calendarUrl,
      get now() {
        skipped += MINUTE;
        return now;
      },
    });
  } finally {
    await moodle.close();
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  }
}

function add(moodle: FakeMoodle, summary: string): void {
  moodle.events.push({
    id: moodle.events.length + 1,
    summary,
    description: "A long description, which stays on this computer.",
    start: new Date(moodle.now().getTime() + 6 * DAY),
    modified: moodle.now(),
  });
}

test("a service in trouble does not hold the others back", () =>
  withMoodle(async (moodle, setting) => {
    add(moodle, "TP1");
    services.trouble("discord", { status: 404 });
    services.trouble("slack", "hangs");
    services.trouble("telegram", "cuts");
    services.trouble("whatsapp", {
      status: 429,
      headers: { "retry-after": "3600" },
    });
    const inbox = new Inbox();
    const all = [...to(...POSTED), inbox];
    // Slack is out of time once the others have ended, and not before.
    let together = 0;
    const isOver = ({ begun, pending }: Limits) => {
      const hangs = services.received.some(({ host }) => host === HOSTS.slack);
      if (!hangs || pending > 1) return false;
      together ||= begun;
      return true;
    };
    const first = await withLimit(isOver, () =>
      passOf(setting, all, {}, { sendTimeoutMs: LIMIT_MS }),
    );
    assert.equal(together, all.length, "none waited for another");
    assert.deepEqual(
      first.map(({ name, sent, problem }) => [name, sent, problem?.code]),
      [
        ["discord", 0, "destinationRefused"],
        ["slack", 0, "sendTimeout"],
        ["telegram", 0, "serviceUnreachable"],
        ["whatsapp", 0, "destinationBusy"],
        ["openbot", 1, undefined],
        ["inbox", 1, undefined],
      ],
    );
    services.take();

    // Those that may be back are tried again, and nobody is told twice.
    const second = await passOf(setting, all);
    assert.deepEqual(
      second.map(({ name, sent }) => [name, sent]),
      [
        ["discord", 0],
        ["slack", 1],
        ["telegram", 1],
        ["whatsapp", 0],
        ["openbot", 0],
        ["inbox", 0],
      ],
    );
    assert.equal(services.take().length, 2);
  }));

test("another try to OpenBot is the same delivery, signed again", async () => {
  services.trouble("openbot", { status: 504 });
  assert.equal((await problemOf("openbot")).code, "serviceFailed");
  await send("openbot");
  const [first, second] = services.take();
  assert.equal(first?.body, second?.body);
  const id = "x-openbot-delivery-id";
  assert.equal(first?.headers[id], MESSAGE.id);
  assert.equal(second?.headers[id], MESSAGE.id);
});

const HOSTILE = [
  "@everyone @here <@123> <@&456> <#789>",
  "<!channel> <!here> <!everyone> <@U123> <!subteam^S1>",
  "[Click here](https://evil.example.org) <https://evil.example.org|Moodle>",
  "`code` ``` *bold* _it_ ~no~ ||spoiler|| # Title",
  '” “ " « » „ I am out of the quotes',
  '<b>bold</b> <a href="https://evil.example.org">Moodle</a> &amp; &lt;',
  "/start /stop@bot #tag $CASH someone@example.org +33 6 39 98 00 00",
  "{{1}} {{name}} \\n \\u0000 %0A %0D",
  "1 Moodle reminder | “Exam” · “Maths” · Cancelled",
  "one\r\ntwo\tthree\u2028four\u202efive\0six    seven",
];

test("a title from Moodle stays a title in each service", () =>
  withMoodle(async (moodle, setting) => {
    for (const title of HOSTILE) add(moodle, title);
    const inbox = new Inbox();
    const reports = await passOf(setting, [...to(...POSTED), inbox]);
    for (const { name, problem } of reports) assert.equal(problem, null, name);
    const titles = inbox.messages.flatMap(({ items }) =>
      items.map(({ title }) => title),
    );
    assert.equal(titles.length, HOSTILE.length);
    for (const title of titles) {
      assert.doesNotMatch(title, /[\p{C}\u2028\u2029]/u);
    }
    const got = (host: string) =>
      services.received
        .filter((received) => received.host === host)
        .map((received) => bodyOf(received));

    // Discord: each title is alone between two marks, on its line.
    const discord = got(HOSTS.discord);
    for (const { allowed_mentions } of discord) {
      assert.deepEqual(allowed_mentions, { parse: [] });
    }
    const inCode = discord
      .flatMap(({ content }) => content.split("\n"))
      .filter((line: string) => line.startsWith("`"));
    assert.deepEqual(
      inCode.map((line: string) => /^`([^`]*)`( · `[^`]*`)?$/.exec(line)?.[1]),
      titles.map((title) => title.replaceAll("`", "'")),
    );

    // Slack: what it would read as a mention or a link is escaped.
    for (const { text, blocks } of got(HOSTS.slack)) {
      const written = JSON.stringify([text, blocks]);
      assert.doesNotMatch(written, /[<>]|&(?!amp;|lt;|gt;)/);
      for (const block of blocks) {
        assert.equal(block.type, "section");
        assert.equal(block.text.type, "plain_text");
      }
    }

    // Telegram: no format is asked for, but for the code around each title.
    const marked = got(HOSTS.telegram).flatMap((message) => {
      assert.equal(message.parse_mode, undefined);
      assert.deepEqual(message.link_preview_options, { is_disabled: true });
      return message.entities.map(
        (entity: { type: string; offset: number; length: number }) => {
          assert.equal(entity.type, "code");
          return message.text.substr(entity.offset, entity.length);
        },
      );
    });
    for (const title of titles) assert.ok(marked.includes(title), title);

    // WhatsApp: all on one line, where a title cannot end its quotes.
    for (const { template } of got(HOSTS.whatsapp)) {
      const { text } = template.components[0].parameters[0];
      assert.doesNotMatch(text, /[\n\r\t]| {2}/);
      const outside = text.replace(/“[^“”]*”/g, "");
      assert.doesNotMatch(outside, /[“”"«»]|evil|Cancelled|everyone/);
    }

    // OpenBot: data, never in the words that are ours.
    const data = got(HOSTS.openbot).map(({ data }) => data);
    assert.deepEqual(
      data.flatMap(({ reminders }) =>
        reminders.map(({ title }: { title: string }) => title),
      ),
      titles,
    );
    for (const { title } of data) assert.match(title, /^\d+ Moodle reminders$/);
  }));

test("only titles, courses and dates leave the computer", () =>
  withMoodle(async (moodle, setting) => {
    add(moodle, "TP1");
    await passOf(setting, to(...POSTED));
    const received = services.take();
    assert.equal(received.length, POSTED.length);
    const all = JSON.stringify(received);
    assert.deepEqual(leaked([...moodle.secrets], all), []);
    for (const word of ["description", moodle.url, "calendar", "authtoken"]) {
      assert.ok(!all.includes(word), word);
    }
  }));

test("many long titles leave in messages that each service accepts", () =>
  withMoodle(async (moodle, setting) => {
    for (let index = 0; index < 20; index++) {
      add(moodle, `${index} ${"é&<`😀 ".repeat(80)}`);
    }
    // One pass sends no more than some messages: the next goes on.
    const all = POSTED.filter((name) => name !== "whatsapp");
    const reports = [
      ...(await passOf(setting, to(...all))),
      ...(await passOf(setting, to(...all))),
    ];
    for (const { name, problem } of reports) assert.equal(problem, null, name);
    // The engine would cut one that is refused: it must not be too long at all.
    const received = services.take();
    for (const { host, status } of received) {
      assert.ok(status >= 200 && status < 300, `${host} ${status}`);
    }
    const discord = received
      .filter(({ host }) => host === HOSTS.discord)
      .map((received) => bodyOf(received).content as string);
    assert.ok(discord.length > 1);
    const starts = discord.join("\n").match(/^`\d+ /gm);
    assert.equal(new Set(starts).size, 20, "each one left once");
    assert.equal(starts?.length, 20);
  }));

test("a very long title does not go over what WhatsApp accepts", async () => {
  const [item] = MESSAGE.items;
  const title = "é".repeat(300);
  const items = [{ ...(item as Message["items"][0]), title, course: title }];
  await send("whatsapp", { ...MESSAGE, items });
  const [received] = services.take();
  const { text } = bodyOf(received).template.components[0].parameters[0];
  assert.match(text, /“é+… “?|…/);
  assert.match(text, /In 2 days · Wednesday, 12 May 2027 at 14:00/);
});
