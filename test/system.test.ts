import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { Home } from "./agent.ts";
import { terminal } from "./desktop.ts";
import { endAll, running, withCleanup } from "./system.ts";

test("programs are found by their arguments, until they have ended", async () => {
  const mark = randomUUID();
  const waits = "setInterval(() => {}, 1000)";
  const child = spawn(process.execPath, ["-e", waits, mark]);
  const found = await running(mark);
  assert.deepEqual(
    found.map(({ pid }) => pid),
    [child.pid],
  );
  assert.ok(found[0]?.arguments.includes("setInterval"));
  await endAll(mark);
  assert.deepEqual(await running(mark), []);
});

test("on Windows, a trial leaves out the settings of whoever runs it", (t) => {
  const home = new Home();
  t.after(() => home.remove());
  const { LOCALAPPDATA, APPDATA } = home.env;
  const link = "https://moodle.example.org/export.php";
  const own = {
    Path: "C:\\Windows",
    USERPROFILE: "C:\\Users\\someone",
    LocalAppData: "C:\\Users\\someone\\local",
    AppData: "C:\\Users\\someone\\settings",
    MOODLE_AGENT_CALENDAR_URL: link,
    Moodle_Agent_Calendar_Url: link,
    moodle_agent_timezone: "Asia/Tokyo",
    MOODLE_AGENT_LANG: "fr",
    MOODLE_AGENT_BROWSER: "C:\\browser.exe",
  };
  const { Path, USERPROFILE } = own;
  assert.deepEqual(terminal(home, "win32", own), {
    Path,
    USERPROFILE,
    LOCALAPPDATA,
    APPDATA,
  });
  for (const platform of ["linux", "darwin"] as const) {
    assert.deepEqual(terminal(home, platform, own), home.env, platform);
  }
});

test("a failure is not hidden by the cleaning up that fails after it", async () => {
  const reports: string[] = [];
  const fails = (message: string) => async () => {
    throw new Error(message);
  };
  const report = (text: string) => void reports.push(text);
  let isClosed = false;
  const close = () => {
    isClosed = true;
  };
  await assert.rejects(
    withCleanup(fails("the cause"), [fails("a consequence")], report),
    /the cause/,
  );
  assert.deepEqual(reports, ["then, cleaning up: Error: a consequence"]);
  await assert.rejects(
    withCleanup(async () => {}, [fails("a consequence"), close], report),
    /a consequence/,
    "alone, it is a failure too",
  );
  assert.ok(isClosed, "the next steps are done all the same");
});

test("a file of tests that cannot end is stopped, and says why", async () => {
  const limit = new URL("limit.ts", import.meta.url).href;
  const server = 'require("node:net").createServer().listen(0, "127.0.0.1")';
  const env = { ...process.env, MOODLE_AGENT_TEST_LIMIT_MS: "300" };
  const child = spawn(
    process.execPath,
    ["--import", limit, "-e", server, "some.test.ts"],
    { env: { ...env, NODE_TEST_CONTEXT: "child-v8" } },
  );
  const [said, [code]] = await Promise.all([
    text(child.stderr),
    once(child, "exit"),
  ]);
  assert.equal(code, 1);
  assert.match(
    said,
    /some\.test\.ts is not over after 0\.3 s\. .*TCPServerWrap/,
  );
});
