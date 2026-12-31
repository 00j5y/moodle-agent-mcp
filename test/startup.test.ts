import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { turnOff } from "../src/autostart.ts";
import { takeTurn, writeAutostart } from "../src/autostart-files.ts";
import type { Result } from "../src/keychain.ts";
import { messagesFor } from "../src/messages.ts";
import { Problem } from "../src/problem.ts";
import { readPaths } from "../src/settings.ts";
import { type Startup, systemStartup } from "../src/startup.ts";
import { Home } from "./agent.ts";

/** Paths that would mean something else in a script, a list or a setting. */
const STARTED = {
  node: `/opt/Élodie & "co"/%h $HOME/node`,
  program: "/opt/<l'appli>/cli.js",
  file: "/data/été 100%/autostart.json",
};

/** What says where the system keeps what it starts: never the true ones. */
const FOLDERS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];

interface Call {
  command: string;
  args: string[];
  input: string;
  timeoutMs: number | undefined;
}

const withLinks = {
  skip: process.platform === "win32" && "a link takes an administrator there",
};

let home: Home;
let before: NodeJS.ProcessEnv;
let calls: Call[];
let answer: (call: Call) => Partial<Result> | null;

beforeEach(() => {
  home = new Home();
  calls = [];
  answer = () => ({});
  before = { ...process.env };
  for (const name of FOLDERS) process.env[name] = home.env[name];
});

afterEach(() => {
  for (const name of FOLDERS) {
    if (before[name] === undefined) delete process.env[name];
    else process.env[name] = before[name];
  }
  home.remove();
});

/** The adapter of a system, with its programs played by `answer`. */
function on(platform: NodeJS.Platform): Startup {
  return systemStartup(
    readPaths(home.env),
    platform,
    async (command, args, input = "", timeoutMs) => {
      const call = { command, args, input, timeoutMs };
      calls.push(call);
      const given = answer(call);
      return given && { code: 0, stdout: "", stderr: "", ...given };
    },
  );
}

const said = () => calls.map(({ args }) => args.join(" "));

const refusal = (code: string) => (error: unknown) =>
  error instanceof Problem && error.code === code;

test("on Linux, a service of this user holds the exact paths", async () => {
  await on("linux").install(STARTED);
  const unit = join(readPaths(home.env).folder, "moodle-agent-mcp.service");
  assert.deepEqual(said(), [`--user enable --now ${unit}`]);
  const text = readFileSync(unit, "utf8");
  assert.ok(
    text.includes(
      String.raw`ExecStart=":/bin/sh" "-c" "exec \"$0\" \"$@\"" "/opt/Élodie & \"co\"/%%h $HOME/node" "/opt/<l'appli>/cli.js" "autostart" "run" "/data/été 100%%/autostart.json"`,
    ),
    text,
  );
  assert.match(text, /^WantedBy=default\.target$/m);
  assert.match(text, /^Restart=on-failure$/m);
  calls = [];
  await on("linux").uninstall();
  assert.equal(said()[0], "--user disable --now moodle-agent-mcp.service");
  assert.equal(existsSync(unit), false);
});

test("on Linux, a service that stays is not told as removed", async () => {
  await on("linux").install(STARTED);
  answer = ({ args }) =>
    args.includes("is-enabled")
      ? { stdout: "enabled\n" }
      : { code: 1, stderr: "Access denied" };
  await assert.rejects(on("linux").uninstall(), refusal("autostartRefused"));
  assert.notEqual(home.file(".service"), "", "can be tried again");
  // Unknown to the system: nothing to remove.
  answer = ({ args }) =>
    args.includes("is-enabled")
      ? { code: 4, stdout: "not-found\n" }
      : { code: 1 };
  await on("linux").uninstall();
  await on("linux").uninstall();
  assert.equal(home.file(".service"), "");
});

test(
  "on Linux, links to a file that is gone are found and removed",
  withLinks,
  async () => {
    const { folder: data } = readPaths(home.env);
    // The system may not have our variables: it then reads the usual folder.
    for (const folder of [
      process.env.XDG_CONFIG_HOME ?? "",
      join(home.folder, ".config"),
    ]) {
      const wants = join(folder, "systemd", "user", "default.target.wants");
      mkdirSync(wants, { recursive: true });
      const unit = join(data, "moodle-agent-mcp.service");
      symlinkSync(unit, join(wants, "..", "moodle-agent-mcp.service"));
      // Some versions make this one lead to the first.
      const next = "../moodle-agent-mcp.service";
      symlinkSync(next, join(wants, "moodle-agent-mcp.service"));
      symlinkSync(unit, join(wants, "moodle-agent-mcp-2.service"));
      assert.equal(await on("linux").owner(), "ours");
      // What the true one says once the file is gone.
      answer = ({ args }) =>
        args.includes("is-enabled")
          ? { code: 4, stdout: "not-found\n" }
          : { code: args.includes("disable") ? 1 : 0 };
      calls = [];
      assert.equal(await on("linux").uninstall(), true);
      assert.ok(said().includes("--user stop moodle-agent-mcp.service"));
      assert.equal(await on("linux").owner(), "none");
      assert.deepEqual(readdirSync(wants), ["moodle-agent-mcp-2.service"]);
    }
  },
);

test("whose reminders start is asked to the system", async () => {
  const { autostartFile, folder } = readPaths(home.env);
  for (const owner of ["ours", "other", "none"] as const) {
    answer = () => ({ stdout: `${owner}\r\n` });
    assert.equal(await on("win32").owner(), owner);
    const { args, input } = calls.at(-1) ?? { args: [], input: "" };
    assert.deepEqual(JSON.parse(input), { file: `"${autostartFile}"` });
    // Run for true by `scheduled-task.test.ts`, where there is a PowerShell.
    assert.match(
      args.at(-1) ?? "",
      /IndexOf\(\$given\.file, \[StringComparison\]::OrdinalIgnoreCase\)\nif \(\$found -ge 0\) \{ 'ours' \} else \{ 'other' \}$/,
    );
  }
  assert.equal(await on("darwin").owner(), "none");
  await on("darwin").install({ ...STARTED, file: autostartFile });
  assert.equal(await on("darwin").owner(), "ours");
  await on("darwin").install(STARTED);
  assert.equal(await on("darwin").owner(), "other");
  // It reads a folder that we do not know.
  for (const [path, owner] of [
    [join(folder, "moodle-agent-mcp.service"), "ours"],
    ["/data/other/moodle-agent-mcp.service", "other"],
    ["", "none"],
  ] as const) {
    answer = () => ({ stdout: `${path}\n` });
    assert.equal(await on("linux").owner(), owner);
  }
  // Without an answer, nothing is sure.
  for (const silent of [null, { code: null }] as const) {
    answer = () => silent;
    assert.equal(await on("win32").owner(), null);
    for (const platform of ["win32", "darwin"] as const) {
      assert.equal(await on(platform).uninstall(), false, platform);
    }
  }
  answer = () => ({ code: 1, stderr: "Failed to connect to bus: No medium" });
  assert.equal(await on("linux").uninstall(), false);
  assert.equal(await on("linux").owner(), "none", "it was never asked to");
  answer = () => null;
  assert.equal(await on("linux").uninstall(), true, "no systemd, no start");
});

test("on Linux, a silent system does not keep the state waiting", async () => {
  await on("linux").install(STARTED);
  calls = [];
  answer = () => ({ code: null });
  assert.equal(await on("linux").owner(), null);
  assert.deepEqual(
    calls.map(({ args: [, action], timeoutMs }) => [action, timeoutMs]),
    [["show", 10_000]],
  );
});

test("a stop leaves the reminders of another installation", async () => {
  const paths = readPaths(home.env);
  const stop = (platform: NodeJS.Platform, takesPlace = false) => {
    // What our own start left here, before the other one took its place.
    writeAutostart(paths.autostartFile, { id: "1", ...STARTED, env: {} });
    calls = [];
    const messages = messagesFor("en", (name) => name);
    const context = { messages, paths, say: () => {} };
    return turnOff(context, on(platform), takesPlace);
  };
  const removal = /bootout|Unregister|disable|stop/;
  for (const platform of ["darwin", "win32", "linux"] as const) {
    answer = ({ args }) => {
      if (args[0] === "print") return { code: 113 };
      const isAsked = !removal.test(args.join(" "));
      return isAsked
        ? { stdout: platform === "linux" ? "/data/other.service" : "other" }
        : {};
    };
    if (platform === "darwin") await on(platform).install(STARTED);
    const before = home.files().filter((path) => path.endsWith(".plist"));
    assert.equal(await stop(platform), "other", platform);
    assert.doesNotMatch(said().join("\n"), removal, platform);
    assert.deepEqual(home.files(), before, "ours alone is erased");
    // To start ours, it has to go.
    await stop(platform, true);
    assert.match(said().join("\n"), removal, platform);
    assert.deepEqual(home.files(), [], platform);
  }
});

test("a slow system is not told as a stop when there is nothing to stop", async () => {
  const paths = readPaths(home.env);
  const messages = messagesFor("en", (name) => name);
  // As PowerShell on a computer that is busy.
  const startup: Startup = {
    install: async () => {},
    owner: () => sleep(1_500, "none" as const),
    uninstall: () => sleep(1_500, true),
    forget: () => {},
  };
  const told = async (takesPlace = false) => {
    const said: string[] = [];
    const say = (text: string) => void said.push(text);
    await turnOff({ messages, paths, say }, startup, takesPlace);
    return said;
  };
  assert.deepEqual(await told(), []);
  assert.deepEqual(await told(true), [], "a first start");
  writeAutostart(paths.autostartFile, { id: "1", ...STARTED, env: {} });
  assert.deepEqual(await told(), [messages.autostartEnds]);
});

test("a file beyond use does not keep the system from being told", async () => {
  const paths = readPaths(home.env);
  const messages = messagesFor("en", (name) => name);
  const { autostartFile } = paths;
  // Left without what was turned on, that someone deleted.
  takeTurn(autostartFile)?.close();
  const [held = ""] = home.files();
  writeFileSync(held, "damaged ".repeat(1000));
  const asked: string[] = [];
  const startup: Startup = {
    install: async () => {},
    owner: async () => {
      asked.push("owner");
      return "ours";
    },
    uninstall: async () => {
      asked.push("uninstall");
      return sleep(1_500, true);
    },
    forget: () => void asked.push("forget"),
  };
  const told: string[] = [];
  const say = (text: string) => void told.push(text);
  await assert.rejects(turnOff({ messages, paths, say }, startup), {
    code: "storeUnreadable",
    detail: held,
  });
  assert.deepEqual(asked, ["owner", "uninstall"]);
  assert.deepEqual(told, [messages.autostartEnds], "it takes seconds");
});

test("on macOS, an agent of this user holds the exact paths", async () => {
  // Known until it is stopped, and a little after.
  let left = 0;
  answer = ({ args }) => {
    if (args[0] === "bootstrap") left = 2;
    if (args[0] === "print") return { code: left-- > 0 ? 0 : 113 };
    return {};
  };
  await on("darwin").install(STARTED);
  const name = "io.github.00j5y.moodle-agent-mcp";
  const plist = join(home.folder, "Library", "LaunchAgents", `${name}.plist`);
  const domain = `gui/${process.getuid?.()}`;
  assert.deepEqual(said(), [
    `enable ${domain}/${name}`,
    `bootstrap ${domain} ${plist}`,
  ]);
  assert.ok(calls.every(({ command }) => command === "/bin/launchctl"));
  const text = readFileSync(plist, "utf8");
  const written = [...text.matchAll(/^ {4}<string>(.*)<\/string>$/gm)].map(
    ([, word = ""]) => word,
  );
  assert.doesNotMatch(written.join(""), /[<>]/, "a tag for macOS");
  const words = written.map((word) =>
    word
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&"),
  );
  assert.deepEqual(words, [
    STARTED.node,
    STARTED.program,
    "autostart",
    "run",
    STARTED.file,
  ]);
  assert.doesNotMatch(text, /&(?!amp;|lt;|gt;)/);
  // Now and at each login, and again after a crash, but not once it has ended.
  assert.match(text, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(
    text,
    /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/,
  );
  if (process.platform !== "win32") {
    assert.equal(statSync(plist).mode & 0o077, 0, "for this user only");
  }
  calls = [];
  await on("darwin").uninstall();
  assert.equal(said()[0], `bootout ${domain}/${name}`);
  assert.equal(said().filter((call) => call.startsWith("print")).length, 3);
  assert.equal(existsSync(plist), false);
});

test("on macOS, an agent that never stops is told, and can be tried again", async (t) => {
  await on("darwin").install(STARTED);
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  answer = ({ args }) => {
    if (args[0] === "bootout") return { code: 5 };
    t.mock.timers.tick(9_000);
    assert.ok(Date.now() < 60_000, "it does not wait for ever");
    return {};
  };
  await assert.rejects(on("darwin").uninstall(), refusal("autostartRefused"));
  assert.notEqual(home.file(".plist"), "");
});

test("on Windows, a task of this user receives the exact paths", async () => {
  await on("win32").install(STARTED);
  const [{ args, input } = { args: [], input: "" }] = calls;
  const script = args.at(-1) ?? "";
  for (const part of [
    /-AtLogOn -User \$user/,
    /-LogonType Interactive -RunLevel Limited/,
    /-ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/,
    /-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries/,
  ]) {
    assert.match(script, part);
  }
  const modules =
    /^Import-Module .*Utility".*\nImport-Module .*ScheduledTasks"/;
  assert.match(script, modules, "searched for otherwise: half a minute");
  assert.doesNotMatch(script, /Élodie|l'appli/, "nothing to escape in it");
  assert.match(input, /^[ -~]+$/, "read the same by an old PowerShell");
  assert.deepEqual(JSON.parse(input), {
    command: STARTED.node,
    arguments: `"${STARTED.program}" "autostart" "start" "${STARTED.file}"`,
  });
  calls = [];
  assert.equal(await on("win32").uninstall(), true);
  const removal = calls[0]?.args.at(-1) ?? "";
  assert.match(
    removal,
    /Unregister-ScheduledTask -TaskPath '\\' -TaskName 'moodle-agent-mcp' /,
  );
  assert.deepEqual(home.files(), []);
});

test("a system that cannot, or does not want to, leaves nothing", async () => {
  for (const [platform, stderr] of [
    ["linux", "Failed to connect to bus: No medium found"],
    ["linux", "System has not been booted with systemd as init system"],
    ["darwin", "Bootstrap failed: 125: Domain does not support this action"],
  ] as const) {
    answer = ({ args }) =>
      args.some((word) => /^(--now|bootstrap)$/.test(word))
        ? { code: 1, stderr }
        : {};
    const install = on(platform).install(STARTED);
    await assert.rejects(install, refusal("autostartMissing"), stderr);
    assert.deepEqual(home.files(), [], stderr);
  }
  for (const platform of ["linux", "darwin", "win32"] as const) {
    answer = () => null;
    const missing = on(platform).install(STARTED);
    await assert.rejects(missing, refusal("autostartMissing"), platform);
    assert.deepEqual(home.files(), [], platform);
    answer = () => ({ code: 5, stderr: `no, ${STARTED.file}` });
    await assert.rejects(on(platform).install(STARTED), (error) => {
      assert.ok(error instanceof Problem);
      assert.equal(error.code, "autostartRefused", platform);
      assert.match(error.detail, /^[\w-]+ 5$/, "never what it wrote");
      return true;
    });
    if (platform === "win32") continue;
    await on(platform).uninstall();
    assert.deepEqual(home.files(), [], platform);
  }
});
