import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { promisify } from "node:util";
import { Home } from "./agent.ts";
import { desktop, terminal } from "./desktop.ts";
import {
  endAll,
  POWERSHELL,
  running,
  timesOfPowershell,
  withCleanup,
} from "./system.ts";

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

test("a trial with a browser only keeps the choice of the browser", (t) => {
  const home = new Home();
  t.after(() => home.remove());
  const { LOCALAPPDATA } = home.env;
  const link = "https://moodle.example.org/export.php";
  const system = { Path: "C:\\Windows", DISPLAY: ":1", USERPROFILE: "real" };
  const own = {
    ...system,
    LocalAppData: "C:\\Users\\someone\\local",
    TMPDIR: "/tmp/someone",
    MOODLE_AGENT_CALENDAR_URL: link,
    Moodle_Agent_Calendar_Url: link,
    moodle_agent_timezone: "Asia/Tokyo",
    MOODLE_AGENT_LANG: "fr",
    MOODLE_AGENT_TEST_SYSTEM: "1",
  };
  const chosen = { MOODLE_AGENT_BROWSER: "/usr/bin/browser" };
  for (const browser of [{}, chosen]) {
    const given = { ...own, ...browser };
    const { TMPDIR } = own;
    assert.deepEqual(desktop(home, "win32", given), {
      ...system,
      TMPDIR,
      LOCALAPPDATA,
      ...browser,
    });
    const { Path, DISPLAY } = system;
    const unix = { Path, DISPLAY, ...home.env, ...browser };
    const { LocalAppData, ...others } = given;
    assert.deepEqual(desktop(home, "darwin", others), { ...unix, TMPDIR });
    assert.deepEqual(desktop(home, "linux", others), {
      ...unix,
      TMPDIR: home.folder,
    });
  }
});

test("a PowerShell that never answers still has its times told", async (t) => {
  const home = new Home();
  t.after(() => home.remove());
  let program = POWERSHELL;
  if (process.platform !== "win32") {
    program = join(home.folder, "powershell");
    writeFileSync(program, "#!/bin/sh\nexec /bin/sleep 60\n", { mode: 0o755 });
  }
  const started = Date.now();
  const wait = "Start-Sleep -Seconds 60";
  const times = await timesOfPowershell(
    process.env,
    "the wait",
    wait,
    6_001,
    program,
  );
  assert.ok(Date.now() - started < 20_000);
  assert.match(times, /^PowerShell alone: .*, with the wait: .* \(stopped\)$/);
});

const isWindows = process.platform === "win32";
const hasPowershell = (process.env.PATH ?? "")
  .split(delimiter)
  .some((folder) => existsSync(join(folder, "pwsh")));

/**
 * Only Windows can run them, but every PowerShell compiles them: a mistake is
 * seen without Windows, in the trials too.
 */
test("what our scripts add to PowerShell compiles", {
  skip: !isWindows && !hasPowershell && "needs PowerShell",
}, async (t) => {
  const pieces = ["../src/", "./"].flatMap((folder) => {
    const from = new URL(folder, import.meta.url);
    return readdirSync(from)
      .filter((name) => name.endsWith(".ts"))
      .flatMap((name) =>
        readFileSync(new URL(name, from), "utf8").match(
          /^Add-Type -Namespace \w+ -Name \w+ -MemberDefinition '[^']*'/gm,
        ),
      )
      .filter((piece) => piece !== null);
  });
  assert.equal(pieces.length, 2, "the keychain, and what freezes a program");
  const home = new Home();
  t.after(() => home.remove());
  const script = ["$ErrorActionPreference = 'Stop'", ...pieces, "'compiled'"];
  const { stdout } = await promisify(execFile)(
    isWindows ? POWERSHELL : "pwsh",
    ["-NoProfile", "-NonInteractive", "-Command", script.join("\n")],
    {
      // It keeps files of its own in the folder of the user.
      env: isWindows
        ? process.env
        : {
            ...home.env,
            PATH: process.env.PATH,
            POWERSHELL_TELEMETRY_OPTOUT: "1",
            DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: "1",
          },
    },
  );
  assert.equal(stdout.trim(), "compiled");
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
