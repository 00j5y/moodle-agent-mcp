import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { type Destination, destinationsFor } from "../src/destinations.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import {
  ACCESS,
  bodyOf,
  FakeServices,
  HOSTS,
  type Posted,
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

let services: FakeServices;

beforeEach(async () => {
  services = await FakeServices.start();
});

afterEach(() => services.close());

/** As the engine gets them, with what is in the vault of the user. */
function to(...names: Posted[]): Destination[] {
  return destinationsFor(names, {
    read: async () => ({ destinations: ACCESS }),
  });
}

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
    const isOver = (limits: Limits) => {
      together = limits.together;
      const hangs = services.received.some(({ host }) => host === HOSTS.slack);
      return hangs && limits.pending === 1;
    };
    const first = await withLimit(isOver, () =>
      passOf(setting, all, {}, { sendTimeoutMs: LIMIT_MS }),
    );
    assert.equal(together, all.length, "all leave at the same time");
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
