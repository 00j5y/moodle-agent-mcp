import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { Result } from "../src/keychain.ts";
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

interface Call {
  command: string;
  args: string[];
  input: string;
}

let home: Home;
let before: NodeJS.ProcessEnv;
let calls: Call[];
let answer: (call: Call) => Partial<Result> | null;

beforeEach(() => {
  home = new Home();
  calls = [];
  answer = () => ({});
  before = { ...process.env };
  const { HOME, USERPROFILE } = home.env;
  Object.assign(process.env, { HOME, USERPROFILE });
});

afterEach(() => {
  for (const name of ["HOME", "USERPROFILE"]) {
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
    async (command, args, input = "") => {
      const call = { command, args, input };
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
  const words = [...text.matchAll(/^ {4}<string>(.*)<\/string>$/gm)].map(
    ([, word = ""]) =>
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
  assert.doesNotMatch(script, /Élodie|l'appli/, "nothing to escape in it");
  assert.match(input, /^[ -~]+$/, "read the same by an old PowerShell");
  assert.deepEqual(JSON.parse(input), {
    command: STARTED.node,
    arguments: `"${STARTED.program}" "autostart" "start" "${STARTED.file}"`,
  });
  calls = [];
  await on("win32").uninstall();
  assert.match(calls[0]?.args.at(-1) ?? "", /Unregister-ScheduledTask/);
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
