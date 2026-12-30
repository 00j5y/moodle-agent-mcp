import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { Agent, cli, Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { DAY, HOUR } from "./reminders.ts";

const PASS_MS = 300_000;

let home: Home;
let moodle: FakeMoodle;

beforeEach(async () => {
  home = new Home();
  moodle = await startFakeMoodle();
  moodle.events.length = 0;
  home.env.MOODLE_AGENT_CALENDAR_URL = moodle.calendarUrl;
});

afterEach(async () => {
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

/** As if the last reading was old enough for another one. */
function age(): void {
  const db = new DatabaseSync(home.file("calendar.db"));
  db.exec(`UPDATE calendar SET attempted_at = attempted_at - ${HOUR}`);
  db.close();
}

function count(text: string, part: string): number {
  return text.split(part).length - 1;
}

test("the settings are shown, changed, and kept for this user only", async () => {
  const usual = await home.run(["settings"]);
  assert.match(usual, /7 days, 2 days, 3 hours/);
  assert.match(usual, /Quiet hours: none\. Destinations: agents\./);
  assert.equal(home.file("settings.json"), "", "nothing to write yet");

  await home.run(["settings", "before", "3h", "10j", "45m", "3h"]);
  await home.run(["settings", "changes", "off"]);
  await home.run(["settings", "quiet", "9:00", "17:30"]);
  const all = await home.run([
    "settings",
    "destinations",
    "terminal",
    "agents",
  ]);
  assert.match(all, /10 days, 3 hours, 45 minutes/);
  assert.match(all, /from 09:00 to 17:30\. Destinations: terminal, agents\./);
  const file = home.file("settings.json");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    before: ["10d", "3h", "45m"],
    changes: false,
    quiet: { from: "09:00", to: "17:30" },
    destinations: ["terminal", "agents"],
  });
  if (process.platform !== "win32") {
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }

  await home.run(["settings", "before", "off"]);
  await home.run(["settings", "changes", "on"]);
  await home.run(["settings", "quiet", "off"]);
  const none = await home.run(["settings", "destinations", "off"]);
  assert.match(none, /Quiet hours: none\. Destinations: none/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    before: [],
    changes: true,
    quiet: null,
    destinations: [],
  });
});

test("a wrong setting is refused with a clear sentence, and changes nothing", async () => {
  await home.run(["settings", "before", "1d"]);
  const file = home.file("settings.json");
  const before = readFileSync(file, "utf8");
  const tooMany = Array.from({ length: 11 }, (_, index) => `${index + 1}d`);
  const cases: [string[], RegExp][] = [
    [["before", "5m"], /delays before a deadline were refused/],
    [["before", "61d"], /delays before a deadline were refused/],
    [["before", "0d"], /delays before a deadline were refused/],
    [["before", "3 h"], /delays before a deadline were refused/],
    [["before", ...tooMany], /10 delays at most/],
    [["changes", "maybe"], /on or off/i],
    [["quiet", "22:00"], /quiet hours were refused/i],
    [["quiet", "22:00", "22:00"], /quiet hours were refused/i],
    [["quiet", "24:00", "7:00"], /quiet hours were refused/i],
    [["destinations", "pigeon"], /agents.*terminal/i],
    [["before"], /help/],
    [["volume", "11"], /help/],
  ];
  await Promise.all(
    cases.map(async ([args, said]) => {
      const output = await home.fail(["settings", ...args]);
      assert.match(output, said, args.join(" "));
    }),
  );
  assert.equal(readFileSync(file, "utf8"), before);
});

test("a settings file edited by hand is respected, or refused as a whole", async () => {
  await home.run(["settings", "destinations", "terminal"]);
  const file = home.file("settings.json");
  add("TP1", 5 * HOUR);
  for (const [text, said] of [
    ["{", /not valid JSON/],
    ["[]", /not valid JSON/],
    ['{"befor": []}', /name that does not exist/],
    ['{"quiet": {"from": "22h", "to": "7h"}}', /quiet hours were refused/],
  ] as const) {
    writeFileSync(file, text);
    // Never another setting than the one the user believes to have.
    const [output, status, pending, deadlines] = await Promise.all([
      home.fail(["remind"]),
      home.run(["status"]),
      home.ask("pending_reminders"),
      home.ask("upcoming_deadlines"),
    ]);
    assert.match(output, said);
    assert.doesNotMatch(output, /TP1/);
    assert.match(status, said);
    assert.match(pending, said);
    assert.match(deadlines, /TP1/);
  }
  // With the mark some editors add, and what is absent left as usual.
  writeFileSync(file, '\ufeff{"destinations": ["terminal"]}');
  assert.match(await home.run(["remind"]), /TP1/);
});

test("reminders are sent once, even by several commands at the same time", async () => {
  assert.match(
    await home.run(["remind"]),
    /agents show reminders by themselves/,
  );
  assert.equal(moodle.requests.length, 0, "nothing to send, nothing to read");

  await home.run(["settings", "destinations", "terminal"]);
  // Now, it is for agents to say nothing.
  assert.match(await home.ask("pending_reminders"), /chose not to be reminded/);
  assert.equal(moodle.requests.length, 0);
  for (const title of ["TP1", "Quiz", "Exam"]) {
    add(title, 6 * DAY);
    if (title !== "TP1") age();
    const outputs = await Promise.all(
      Array.from({ length: 4 }, () => home.run(["remind"])),
    );
    const all = outputs.join("");
    assert.equal(count(all, `“${title}”`), 1, all);
    assert.equal(count(all, "“"), 1, "only what is new");
    assert.equal(count(all, "Nothing to send for now."), 3);
  }
  const status = await home.run(["status"]);
  assert.match(status, /terminal: last sent on /);
  assert.doesNotMatch(status, /Failures/);
});

test("a reminder that could not be sent makes the command fail", async () => {
  await home.run(["settings", "destinations", "terminal"]);
  add("TP1", 5 * HOUR);
  const child = spawn(process.execPath, [cli, "remind"], { env: home.env });
  // The terminal was closed meanwhile.
  child.stdout.destroy();
  let said = "";
  child.stderr.setEncoding("utf8").on("data", (text) => {
    said += text;
  });
  const [code] = await once(child, "close");
  assert.equal(code, 1);
  assert.match(said, /^terminal: .*\n$/, "said in one line, not a crash");
  const status = await home.run(["status"]);
  assert.match(status, /terminal: .*Failures/s);
});

test("signing out also erases the reminders and their settings", async () => {
  await home.run(["settings", "destinations", "terminal", "agents"]);
  const settings = home.file("settings.json");
  add("TP1", 5 * HOUR);
  await home.run(["remind"]);
  await home.ask("pending_reminders");
  const [{ id }] = JSON.parse(await home.ask("upcoming_deadlines")).deadlines;
  const agent = await Agent.start(home.env);
  await agent.call("mark_as_done", { deadline: id });
  await agent.close();

  const db = new DatabaseSync(home.file("calendar.db"));
  const rows = (table: string) =>
    db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n;
  const tables = ["destination", "told", "done"];
  assert.deepEqual(tables.map(rows), [2, 2, 1]);
  await home.run(["signout"]);
  assert.deepEqual(tables.map(rows), [0, 0, 0]);
  db.close();
  assert.ok(!existsSync(settings));
});

/**
 * Loaded before the command: 5 minutes pass at each wait between two passes.
 * After so many waits, the user stops it.
 */
const fastClock = (waits: number) => `
import timers from "node:timers/promises";
import { syncBuiltinESMExports } from "node:module";
const now = Date.now;
const sleep = timers.setTimeout;
let skipped = 0;
let waits = 0;
Date.now = () => now() + skipped;
timers.setTimeout = (ms, ...rest) => {
  if (ms < ${PASS_MS}) return sleep(ms, ...rest);
  skipped += ms;
  if (++waits === ${waits}) process.emit("SIGINT");
  return sleep(10, ...rest);
};
syncBuiltinESMExports();`;

/**
 * On macOS, a standard stream takes one more file the first time it is used.
 * With this, there is none left from the first request on.
 */
const NO_LATE_STREAM = `
import net from "node:net";
const { Socket } = net;
const { fetch } = globalThis;
let isLate = false;
globalThis.fetch = (...args) => {
  isLate = true;
  return fetch(...args);
};
net.Socket = class extends Socket {
  constructor(options) {
    if (isLate && [1, 2].includes(options?.fd)) throw new Error("open EMFILE");
    super(options);
  }
};`;

test("a command left open sends each reminder when it is due", async () => {
  await home.run(["settings", "destinations", "terminal"]);
  add("TP1", 4 * HOUR);
  // Moodle does not answer at first.
  moodle.addFault({
    path: "/moodle/calendar/export_execute.php",
    status: 503,
    times: 1,
  });
  const passes = (5 * HOUR) / PASS_MS;
  const preload = encodeURIComponent(fastClock(passes));
  const output = await home.run(["watch"], "", {
    NODE_OPTIONS: `--import=data:text/javascript,${preload}`,
  });
  assert.equal(count(output, "503"), 1, "said once, not at each pass");
  assert.equal(count(output, "Reminders work again."), 1);
  assert.equal(count(output, "“TP1”"), 2, output);
  assert.match(output, /“TP1”\nIn 4 hours.*“TP1”\nIn 3 hours.*Stopped/s);
  // Every 15 minutes at most, plus the one that failed.
  assert.ok(moodle.requests.length <= 2 + passes / 3, "too many readings");
  assert.ok(moodle.requests.length >= passes / 3 - 1, "too few readings");
  assert.ok(
    moodle.requests.every(({ path }) => path.includes("/calendar/export_")),
  );
});

test("a reminder leaves even when no file can be opened any more", async () => {
  await home.run(["settings", "destinations", "terminal"]);
  add("TP1", 5 * HOUR);
  const output = await home.run(["remind"], "", {
    NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(NO_LATE_STREAM)}`,
  });
  assert.match(output, /TP1/);
});

test("a command left open can still say what is wrong when no file can be opened", async () => {
  await home.run(["settings", "destinations", "terminal"]);
  add("TP1", 5 * HOUR);
  moodle.addFault({
    path: "/moodle/calendar/export_execute.php",
    status: 503,
    times: 1,
  });
  const preload = encodeURIComponent(fastClock(6) + NO_LATE_STREAM);
  const output = await home.run(["watch"], "", {
    NODE_OPTIONS: `--import=data:text/javascript,${preload}`,
  });
  assert.match(output, /503.*“TP1”.*Reminders work again.*Stopped/s);
});

for (const mode of ["legacy", "auto"] as const) {
  test(`agents show their reminders once, and mark deadlines as done (${mode})`, async () => {
    add("TP1", 5 * DAY);
    add("Quiz", 6 * DAY);
    /** What an agent that has just been opened gives. */
    async function open<T>(
      name: string,
      use: (agent: Agent) => Promise<T>,
    ): Promise<T> {
      const agent = await Agent.start(home.env, mode, name);
      try {
        return await use(agent);
      } finally {
        await agent.close();
      }
    }
    const titles = async (agent: Agent) => {
      const { text, isError } = await agent.call("pending_reminders");
      assert.equal(isError, false, text);
      const { reminders } = JSON.parse(text);
      return reminders.map(({ title }: { title: string }) => title);
    };

    assert.deepEqual(await open("claude-code", titles), ["TP1", "Quiz"]);
    // The same user of the same agent, on the same computer.
    assert.deepEqual(await open("claude-ai", titles), []);
    assert.deepEqual(await open("codex-mcp-client", titles), ["TP1", "Quiz"]);

    await open("claude-code", async (agent) => {
      const { text } = await agent.call("upcoming_deadlines");
      const [tp] = JSON.parse(text).deadlines;
      const unknown = await agent.call("mark_as_done", { deadline: "TP1" });
      assert.equal(unknown.isError, true);
      const marked = await agent.call("mark_as_done", { deadline: tp.id });
      assert.match(marked.text, /TP1/);
      assert.match(marked.text, /Nothing was sent to Moodle/);
    });
    const quiz = moodle.events[1];
    const tp1 = moodle.events[0];
    assert.ok(quiz && tp1);
    for (const event of [quiz, tp1]) {
      event.start = new Date(event.start.getTime() + DAY);
    }
    age();
    // For every agent: it is the user who is done with it.
    assert.deepEqual(await open("claude-code", titles), ["Quiz"]);
    assert.deepEqual(await open("codex-mcp-client", titles), ["Quiz"]);

    await open("codex-mcp-client", async (agent) => {
      const { text } = await agent.call("upcoming_deadlines");
      const { deadlines } = JSON.parse(text);
      const [tp] = deadlines.filter(({ done }: { done: boolean }) => done);
      assert.equal(tp.title, "TP1");
      const args = { deadline: tp.id, done: false };
      assert.match((await agent.call("mark_as_done", args)).text, /are back/);
      assert.deepEqual(await titles(agent), ["TP1"]);
    });
    assert.ok(moodle.requests.every(({ method }) => method === "GET"));
  });
}
