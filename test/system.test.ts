import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { type TestContext, test } from "node:test";
import { isHelper } from "../src/browser.ts";
import { LIST, listPrograms, programsWith } from "../src/programs.ts";
import { Home } from "./agent.ts";
import { browserGone, desktop, note, terminal, trial } from "./desktop.ts";
import {
  active,
  activeIn,
  anyPowershell,
  endAll,
  freeze,
  POWERSHELL,
  PROGRAMS,
  programsIn,
  running,
  timesOfPowershell,
  until,
  untilOver,
  withCleanup,
  withPowershell,
} from "./system.ts";

const isWindows = process.platform === "win32";

test("programs are found by their arguments, until they have ended", async (t) => {
  const mark = `Élève d'été ${randomUUID()}`;
  const waits = "setInterval(() => {}, 1000)";
  const child = spawn(process.execPath, ["-e", waits, mark]);
  // Left running, it would keep this file from ending.
  t.after(() => child.kill("SIGKILL"));
  const found = await running(mark);
  assert.deepEqual(
    found.map(({ pid }) => pid),
    [child.pid],
  );
  assert.ok(found[0]?.arguments.includes("setInterval"));
  await endAll(mark);
  assert.deepEqual(await running(mark), []);
});

/**
 * Put before our scripts: a browser of ours, for an account whose name has
 * accents, and a program that hides its arguments. Windows writes in the letters
 * of its own country, another PowerShell in those of Western Europe.
 */
const TWO_PROGRAMS = `function Get-CimInstance {
  $name = "$([char]0xC9)l$([char]0xE8)ve $([char]0x141)"
  [pscustomobject]@{ ProcessId = 12; ParentProcessId = 1; CreationDate = [DateTime]::UtcNow; ThreadCount = 7; CommandLine = "C:\\chrome.exe --type=x ""--user-data-dir=C:\\$name\\p""" }
  [pscustomobject]@{ ProcessId = 13; ParentProcessId = 12; CommandLine = $null }
}
${isWindows ? "" : "[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(28591)"}
`;

test("on Windows, accents do not hide a program", withPowershell, async (t) => {
  const home = new Home();
  t.after(() => home.remove());
  const list = async (script: string) =>
    (await anyPowershell(TWO_PROGRAMS + script, home.env)).stdout;
  const profile = "C:\\Élève Ł\\p";
  const command = `C:\\chrome.exe --type=x "--user-data-dir=${profile}"`;
  assert.deepEqual(programsIn(await list(PROGRAMS)), [
    { pid: 12, parent: 1, arguments: command },
    { pid: 13, parent: 12, arguments: "" },
  ]);
  const [found, ...others] = programsWith("chrome", await list(LIST));
  assert.deepEqual([found?.pid, found?.threads, others], [12, 7, []]);
  assert.match(found?.startedAt ?? "", /^\d{18}$/);
  const helper = ["C:\\chrome.exe --type="];
  assert.ok(isHelper(found?.command ?? "", helper, [profile], "win32"));
});

test("on macOS, accents do not hide a program", async () => {
  const profile = "/Users/Élève/p";
  // As `ps` does there: each byte of an accent in letters, without a language.
  const seen = await listPrograms("darwin", async (command, args) => {
    const isTold = [command, ...args].join(" ").includes("LC_ALL=en_US.UTF-8");
    const shown = isTold ? profile : "/Users/M-CM^Il\\M-CM-(ve/p";
    const stdout = `12 1 /chrome --type=x --user-data-dir=${shown}\n`;
    return { code: 0, stdout, stderr: "" };
  });
  const [found] = programsWith("chrome", seen ?? "");
  const command = found?.command ?? "";
  assert.ok(
    isHelper(command, ["/chrome --type="], [profile], "darwin"),
    command,
  );
});

test("the list of this computer shows a path that has accents", async (t) => {
  const profile = join(tmpdir(), `Élève d'été ${randomUUID()}`);
  const args = ["-e", "setInterval(() => {}, 1000)", "--"];
  const child = spawn(process.execPath, [
    ...args,
    `--user-data-dir=${profile}`,
  ]);
  t.after(() => child.kill("SIGKILL"));
  await once(child, "spawn");
  const list = programsWith("", (await listPrograms()) ?? "");
  const command = list.find(({ pid }) => pid === child.pid)?.command ?? "";
  assert.ok(isHelper(command, [process.execPath], [profile]), command);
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
    const PATH = "/usr/bin";
    const unix = { Path, DISPLAY, ...home.env, PATH, ...browser };
    const { LocalAppData, ...others } = { ...given, PATH };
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

/**
 * Only Windows can run them, but every PowerShell compiles them: a mistake is
 * seen without Windows, in the trials too.
 */
test(
  "what our scripts add to PowerShell compiles",
  withPowershell,
  async (t) => {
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
    assert.equal(
      pieces.length,
      3,
      "the keychain, what freezes a program, and what tells its end",
    );
    const home = new Home();
    t.after(() => home.remove());
    const script = ["$ErrorActionPreference = 'Stop'", ...pieces, "'compiled'"];
    const { stdout } = await anyPowershell(script.join("\n"), home.env);
    assert.equal(stdout.trim(), "compiled");
  },
);

test("only a program that Windows says to be over is not active", async (t) => {
  const program = { pid: 12, parent: 1, arguments: "" };
  const other = { pid: 1, parent: 0, arguments: "" };
  const isActive = (states: string) => activeIn([program], states).length > 0;
  for (const states of ["12 absent", "12 exit 0", "12 exit 4294967295"]) {
    assert.ok(!isActive(`1 exit 259\r\n${states}\r\n`), states);
  }
  for (const states of [
    "",
    "12 exit 259",
    "12 exit",
    "12 exit ",
    "12 refused",
    "12 refused 5",
    "112 absent",
    "112 exit 0",
    "12 absent-minded",
    "1 absent\r\n1 exit 0",
  ]) {
    assert.ok(isActive(states), states);
  }
  const states = "1 exit 0\r\n12 exit 259\r\n";
  assert.deepEqual(activeIn([other, program], states), [program]);
  assert.deepEqual(await active([]), []);

  // On this system: at work, then stuck, then ended.
  const mark = randomUUID();
  const waits = "setInterval(() => {}, 1000)";
  const child = spawn(process.execPath, ["-e", waits, mark]);
  t.after(() => child.kill("SIGKILL"));
  const started = await running(mark);
  assert.equal(started.length, 1);
  assert.deepEqual(await active(started), started);
  await freeze(started);
  assert.deepEqual(await active(started), started);
  const list = () => running(mark);
  await assert.rejects(untilOver(list, "its end", 100), /its end/);
  child.kill("SIGKILL");
  await untilOver(list, "its end", 5_000);
  await until(async () => (await active(await list())).length === 0, "its end");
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

test("a trial fails when a program stays, and says since when", async () => {
  const told: string[] = [];
  const context = {
    name: "a trial",
    diagnostic: (text: string) => void told.push(text),
  };
  let folder = "";
  await assert.rejects(
    trial(context as unknown as TestContext, async (_, home) => {
      folder = home.folder;
      const start = (...given: string[]) => {
        const waits = "setInterval(() => {}, 1000)";
        return spawn(process.execPath, ["-e", waits, "--", folder, ...given]);
      };
      const both = [start(), start("--type=renderer")];
      const listed = async () => (await running(folder)).length;
      await until(async () => (await listed()) === both.length, "both");
      note(home, "window ready");
      both[0]?.kill("SIGKILL");
      // Windows can list one for a while after its end.
      await until(async () => (await listed()) === 1, "the end of the first");
      await browserGone(home, 1_000);
    }),
    /still waiting after 1 s: the end of the browser/,
  );
  const said = told.join("\n");
  assert.match(
    said,
    /itself was gone for \d+\.\d s;.*"programs":\["renderer"\]/,
  );
  assert.match(said, /steps: window ready at .*, browser itself gone at /);
  assert.doesNotMatch(said, /nothing left/);
  assert.ok(!said.includes(folder), "no path");
  // Windows can list one for a while after its end, here too.
  const left = await active(await running(folder));
  assert.deepEqual(left, [], "stopped afterwards");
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
