import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { CalendarLink } from "../src/calendar-link.ts";
import { messagesFor } from "../src/messages.ts";
import { Problem } from "../src/problem.ts";
import { updateCalendar } from "../src/reading.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { TimeZone } from "../src/timezone.ts";
import { Agent, cli, Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { DAY, HOUR } from "./reminders.ts";

/** Another program holds the file for longer than ours can wait. */

const BUSY = /Another moodle-agent-mcp command is using the data/;
const zone = new TimeZone("Europe/Paris");

let home: Home;
let moodle: FakeMoodle;
let holder: DatabaseSync | undefined;

beforeEach(async () => {
  home = new Home();
  moodle = await startFakeMoodle();
  moodle.events.length = 0;
  add("TP1");
});

afterEach(async () => {
  holder?.close();
  holder = undefined;
  await moodle.close();
  home.remove();
});

function add(summary: string): void {
  moodle.events.push({
    id: moodle.events.length + 1,
    summary,
    description: "",
    start: new Date(Date.now() + 6 * DAY),
    modified: new Date(),
  });
}

/** While it writes, the others can still read; not while it ends. */
function hold(file: string, isEnding = false): void {
  holder ??= new DatabaseSync(file);
  holder.exec(isEnding ? "BEGIN EXCLUSIVE" : "BEGIN IMMEDIATE");
}

function release(): void {
  holder?.exec("ROLLBACK");
}

/** As if the last reading was old enough for another one. */
function age(file: string): void {
  const db = new DatabaseSync(file);
  db.exec(`UPDATE calendar SET attempted_at = attempted_at - ${HOUR}`);
  db.close();
}

test("a reading that cannot be written keeps what is known, and loses no change", async () => {
  const file = `${home.folder}/calendar.db`;
  const link = new CalendarLink(moodle.calendarUrl);
  let now = Date.now();
  let isCurrent = async () => true;
  const read = () =>
    Store.use(
      file,
      async (store) => {
        const state = await updateCalendar(
          store,
          link,
          zone,
          () => now,
          () => isCurrent(),
        );
        return {
          problem: state.problem?.code,
          titles: store.events(link.id).map(({ title }) => title),
          changes: store.changes(link.id, 0).length,
        };
      },
      20,
    );
  const known = { problem: "storeBusy", titles: ["TP1"], changes: 0 };

  // Nothing to fall back on.
  await Store.use(file, () => {});
  hold(file);
  await assert.rejects(read(), isBusy);
  release();
  assert.deepEqual(await read(), { ...known, problem: undefined });

  add("Quiz");
  now += HOUR;
  hold(file);
  assert.deepEqual(await read(), known);
  release();

  // Taken during the download.
  isCurrent = async () => {
    hold(file);
    return true;
  };
  assert.deepEqual(await read(), known);
  release();
  isCurrent = async () => true;
  now += 30_000;
  const found = { problem: undefined, titles: ["TP1", "Quiz"], changes: 1 };
  assert.deepEqual(await read(), found);
});

test("agents still answer with the dates they know", async () => {
  const env = { ...home.env, MOODLE_AGENT_CALENDAR_URL: moodle.calendarUrl };
  const [first, second] = await Promise.all([
    Agent.start(env),
    Agent.start(env),
  ]);
  try {
    assert.match((await first.call("upcoming_deadlines")).text, /TP1/);
    const file = home.file("calendar.db");

    age(file);
    hold(file);
    for (const answer of await Promise.all([
      first.call("upcoming_deadlines"),
      second.call("upcoming_deadlines"),
      second.call("recent_changes"),
    ])) {
      assert.equal(answer.isError, false);
      assert.match(answer.text, BUSY);
    }
    release();
    assert.doesNotMatch((await first.call("upcoming_deadlines")).text, BUSY);

    // Not even readable. What this one knows is in its memory.
    hold(file, true);
    const [known, unknown] = await Promise.all([
      first.call("upcoming_deadlines"),
      first.call("recent_changes"),
    ]);
    assert.equal(known.isError, false);
    assert.match(known.text, /TP1/);
    assert.match(known.text, BUSY);
    // It never read these: it says so, instead of telling that nothing changed.
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, BUSY);
    release();

    const { text } = await first.call("upcoming_deadlines");
    assert.match(text, /TP1/);
    assert.doesNotMatch(text, BUSY);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});

test("dates in memory do not outlive their link", async () => {
  await home.run(["calendar", "--key-file"], moodle.calendarUrl);
  const agent = await Agent.start(home.env);
  try {
    assert.match((await agent.call("upcoming_deadlines")).text, /TP1/);
    hold(home.file("calendar.db"), true);
    // It says that the dates are still there. The link is not.
    assert.match(await home.fail(["signout"]), BUSY);
    const { text, isError } = await agent.call("upcoming_deadlines");
    assert.equal(isError, true);
    assert.doesNotMatch(text, /TP1/);

    // Dates of another calendar are not those the user asks for.
    const url = moodle.calendarUrl.replace("recentupcoming", "custom");
    assert.match(await home.fail(["calendar", "--key-file"], url), BUSY);
    const other = await agent.call("upcoming_deadlines");
    assert.equal(other.isError, true);
    assert.match(other.text, BUSY);
    assert.doesNotMatch(other.text, /TP1/);
    release();
    await home.run(["signout"]);
  } finally {
    await agent.close();
  }
});

test("an empty vault that cannot be erased is told, and is of use later", async () => {
  // Long enough for the test to take the vault before the link is saved.
  const path = "/moodle/calendar/export_execute.php";
  moodle.addFault({ path, delayMs: 2000, times: 1 });
  const saving = home.fail(["calendar", "--key-file"], moodle.calendarUrl);
  while (moodle.requests.length === 0) await sleep(5);
  hold(home.file("vault.db"));
  const output = await saving;
  assert.match(output, BUSY);
  assert.match(output, /^An empty vault and its encryption key are left/m);
  assert.doesNotMatch(output, /authtoken/);
  release();
  assert.ok(home.file("vault.key"), "it was true");

  await home.run(["calendar", "--key-file"], moodle.calendarUrl);
  assert.ok(!home.isVaultEmpty());
  await home.run(["signout"]);
  assert.ok(!home.file("vault.key"));
});

/** The server in this process, to choose when its answers are given. */
async function withServer(
  use: (
    ask: () => ReturnType<typeof answerOf>,
    gives: (() => void)[],
  ) => unknown,
): Promise<void> {
  const env = { ...home.env, MOODLE_AGENT_CALENDAR_URL: moodle.calendarUrl };
  const gives: (() => void)[] = [];
  const server = createServer(messagesFor("en"), env, (_request, run) => {
    gives.push(run);
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(theirs), client.connect(ours)]);
  try {
    await use(() => answerOf(client), gives);
  } finally {
    await client.close();
  }
}

async function answerOf(client: Client) {
  const { content, isError } = await client.callTool({
    name: "pending_reminders",
    arguments: {},
  });
  const [block] = content;
  return {
    text: block?.type === "text" ? block.text : "",
    isError: isError ?? false,
  };
}

test("a reminder given while the file is busy is not given twice", () =>
  withServer(async (ask, gives) => {
    assert.match((await ask()).text, /TP1/);
    const file = home.file("calendar.db");
    hold(file);
    gives.pop()?.();
    // It cannot be noted yet: nothing is given again meanwhile.
    const { text, isError } = await ask();
    assert.equal(isError, true);
    assert.match(text, BUSY);
    assert.equal(gives.length, 0);
    release();
    const told = () =>
      Store.use(file, () =>
        holder?.prepare("SELECT count(*) n FROM told").get(),
      );
    for (const end = Date.now() + 5000; Date.now() < end; await sleep(50)) {
      if ((await told())?.n === 1) break;
    }
    assert.equal((await told())?.n, 1, "noted without being asked");
    assert.doesNotMatch((await ask()).text, /TP1/);
  }));

test("a reminder that could not be noted is not given", () =>
  withServer(async (ask, gives) => {
    // It did not reach the agent.
    assert.match((await ask()).text, /TP1/);
    gives.pop();
    // The dates are recent: there is nothing to read, only to note.
    hold(home.file("calendar.db"));
    const { text, isError } = await ask();
    assert.equal(isError, true);
    assert.match(text, BUSY);
    assert.equal(gives.length, 0);
    release();
    assert.match((await ask()).text, /TP1/);
  }));

test("a reminder that did not reach the agent is given again", () =>
  withServer(async (ask, gives) => {
    assert.match((await ask()).text, /TP1/);
    assert.match((await ask()).text, /TP1/);
    gives.pop()?.();
    await sleep(100);
    assert.doesNotMatch((await ask()).text, /TP1/);
  }));

test("a reminder is not noted when the agent closed before reading it", async () => {
  await home.run(["calendar", "--key-file"], moodle.calendarUrl);
  const { env } = home;
  const child = spawn(process.execPath, [cli], {
    env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const say = (message: object) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  child.stdin.on("error", () => {});
  const closed = once(child, "close");
  const clientInfo = { name: "test", version: "1.0.0" };
  const protocolVersion = "2025-06-18";
  const params = { protocolVersion, clientInfo, capabilities: {} };
  say({ id: 1, method: "initialize", params });
  await once(child.stdout, "data");
  child.stdout.destroy();
  say({ method: "notifications/initialized" });
  const call = { name: "pending_reminders", arguments: {} };
  say({ id: 2, method: "tools/call", params: call });
  // It stops by itself, once it has tried to answer.
  await closed;
  assert.match(await home.ask("pending_reminders"), /TP1/);
  assert.doesNotMatch(await home.ask("pending_reminders"), /TP1/);
});

function isBusy(error: unknown): boolean {
  return error instanceof Problem && error.code === "storeBusy";
}
