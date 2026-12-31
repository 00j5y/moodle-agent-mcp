import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { cli } from "./agent.ts";
import { fastClock, PASS_MS, preloaded } from "./fast-clock.ts";
import { add, age, count, home, moodle } from "./reminder-home.ts";
import { DAY, HOUR } from "./reminders.ts";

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
  // The first two passes get no answer from Moodle.
  moodle.addFault({
    path: "/moodle/calendar/export_execute.php",
    status: 503,
    times: 2,
  });
  const passes = (5 * HOUR) / PASS_MS;
  const output = await home.run(["watch"], "", {
    NODE_OPTIONS: preloaded(fastClock(passes)),
  });
  assert.equal(count(output, "503"), 1, "said once, not at each pass");
  assert.equal(count(output, "Reminders work again."), 1);
  assert.equal(count(output, "“TP1”"), 2, output);
  assert.match(output, /“TP1”\nIn 4 hours.*“TP1”\nIn 3 hours.*Stopped/s);
  // Every 15 minutes at most, plus the two that failed.
  assert.ok(moodle.requests.length <= 3 + passes / 3, "too many readings");
  assert.ok(moodle.requests.length >= passes / 3 - 1, "too few readings");
  assert.ok(
    moodle.requests.every(({ path }) => path.includes("/calendar/export_")),
  );
});

test("a reminder leaves even when no file can be opened any more", async () => {
  await home.run(["settings", "destinations", "terminal"]);
  add("TP1", 5 * HOUR);
  const output = await home.run(["remind"], "", {
    NODE_OPTIONS: preloaded(NO_LATE_STREAM),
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
  const output = await home.run(["watch"], "", {
    NODE_OPTIONS: preloaded(fastClock(6) + NO_LATE_STREAM),
  });
  assert.match(output, /503.*“TP1”.*Reminders work again.*Stopped/s);
});
