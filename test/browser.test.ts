import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isOfBrowser, pathsOf, removeProfiles } from "../src/browser.ts";
import type { Result } from "../src/keychain.ts";
import {
  isInUse,
  listPrograms,
  programsWith,
  stopPrograms,
} from "../src/programs.ts";
import { cli, type Home } from "./agent.ts";
import {
  browserGone,
  browserOf,
  closingsOf,
  profileFolders,
  trial,
} from "./desktop.ts";
import { Browser } from "./fake-moodle/browser.ts";
import type { FakeMoodle } from "./fake-moodle/server.ts";
import { endAll, until } from "./system.ts";

const CRASHES = "crashpad-handler";
const fake = fileURLToPath(new URL("fake-browser.ts", import.meta.url));

/** One file to start, like a real one: Windows cannot do that with a script. */
const onUnix = {
  skip: process.platform === "win32" && "Windows cannot start a fake browser",
};

/**
 * Signs in with the fake browser. Once the command says this, sends it a signal:
 * by default, as a user who gives up.
 */
async function signIn(
  moodle: FakeMoodle,
  home: Home,
  env: NodeJS.ProcessEnv,
  stopAt?: RegExp,
  signal: NodeJS.Signals = "SIGINT",
) {
  // On macOS, a browser is an application: its programs are all in its folder.
  const application = join(home.folder, "Fake Browser.app", "Contents");
  const isMac = process.platform === "darwin";
  mkdirSync(join(application, "MacOS"), { recursive: true });
  const program = join(application, "MacOS", "browser");
  writeFileSync(
    program,
    `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`,
  );
  chmodSync(program, 0o700);
  const child = spawn(
    process.execPath,
    [cli, "signin", moodle.url, "--key-file"],
    {
      env: {
        ...home.env,
        MOODLE_AGENT_BROWSER: program,
        DISPLAY: ":0",
        ...(isMac && { FAKE_PATH: join(application, "Helpers", "helper") }),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let said = "";
  let isStopped = false;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (text) => {
      said += text;
      // Only once: the second time is a stop by force.
      if (!isStopped && stopAt?.test(said)) {
        isStopped = child.kill(signal);
      }
    });
  }
  const [code] = await once(child, "close");
  return { code, said };
}

/** What the fake browser needs to end up signed in. */
async function session(moodle: FakeMoodle): Promise<NodeJS.ProcessEnv> {
  const browser = new Browser();
  await browser.signIn(moodle);
  const FAKE_SESSION = browser.cookies.get("MoodleSession");
  return { FAKE_PAGE: `${moodle.url}/my/`, FAKE_SESSION };
}

/** What was stopped, when these programs were still there. */
function assertStopped(home: Home, ...expected: string[]) {
  const [closing] = closingsOf(home);
  assert.ok(closing);
  assert.deepEqual(closing.late.sort(), expected.sort());
  assert.deepEqual(closing.stopped.sort(), expected.sort());
  assert.ok(closing.isErased);
}

async function assertNothingComesBack(home: Home) {
  assert.deepEqual(profileFolders(home), [], "erased");
  await browserGone(home);
  assert.deepEqual(profileFolders(home), [], "nothing came back");
}

test("a profile is erased for good, however the sign-in ends", {
  ...onUnix,
  concurrency: true,
}, async (t: TestContext) => {
  await Promise.all([
    t.test("signed in", (t) =>
      trial(t, async (moodle, home) => {
        const { code, said } = await signIn(
          moodle,
          home,
          await session(moodle),
        );
        assert.equal(code, 0, said);
        assert.match(said, /Signed in/);
        assert.doesNotMatch(said, /temporary profile|slow to close/);
        assertStopped(home);
        await assertNothingComesBack(home);
      }),
    ),

    t.test("signed in, when a program goes on writing", (t) =>
      trial(t, async (moodle, home) => {
        const env = { FAKE_END: "60000", FAKE_WRITES: "1" };
        const { code, said } = await signIn(moodle, home, {
          ...(await session(moodle)),
          ...env,
        });
        assert.equal(code, 0, said);
        assert.match(said, /slow to close.*Signed in/s);
        assert.doesNotMatch(said, /temporary profile/);
        assertStopped(home, "last");
        assert.deepEqual(await browserOf(home), [], "none is left");
        await assertNothingComesBack(home);
      }),
    ),

    t.test("closed by the user, when several programs are stuck", (t) =>
      trial(t, async (moodle, home) => {
        const others = ["renderer", "gpu-process", "utility", CRASHES];
        const { code, said } = await signIn(moodle, home, {
          FAKE_PROGRAMS: ["renderer", "renderer", ...others].join(","),
          FAKE_STUCK: "1",
        });
        assert.equal(code, 1);
        assert.match(said, /slow to close.*window was closed/s);
        assertStopped(home, ...others);
        assert.deepEqual(await browserOf(home), [], "none is left");
        await assertNothingComesBack(home);
      }),
    ),

    t.test("cancelled, when the browser and its programs are stuck", (t) =>
      trial(t, async (moodle, home) => {
        const others = ["zygote", CRASHES];
        const env = {
          FAKE_PAGE: `${moodle.url}/login/index.php`,
          FAKE_PROGRAMS: others.join(","),
          FAKE_STUCK: "1",
          FAKE_DEAF: "1",
        };
        const { code, said } = await signIn(moodle, home, env, /window opens/);
        assert.equal(code, 1);
        assert.match(said, /slow to close.*Cancelled/s);
        assert.equal(said.match(/slow to close/g)?.length, 1, "said once");
        const [closing] = closingsOf(home);
        assert.ok(closing?.wasStopped);
        assertStopped(home, ...others);
        await assertNothingComesBack(home);
      }),
    ),

    t.test("the session is there before the browser has gone", (t) =>
      trial(t, async (moodle, home) => {
        const env = { ...(await session(moodle)), FAKE_STUCK: "1" };
        const { said } = await signIn(
          moodle,
          home,
          env,
          /slow to close/,
          "SIGKILL",
        );
        assert.doesNotMatch(said, /Signed in/);
        assert.match(await home.ask("connection_status"), /session .*: active/);
        await endAll(basename(home.folder));
        await home.run(["signout"]);
      }),
    ),

    t.test("the one of another sign-in is left alone", (t) =>
      trial(t, async (moodle, home) => {
        const go = join(home.folder, "go");
        const env = { ...(await session(moodle)), FAKE_STUCK: "1" };
        const second = signIn(moodle, home, { ...env, FAKE_WAIT: go });
        await until(async () => (await browserOf(home)).length > 1, "both");
        const [other = ""] = profileFolders(home);
        const pids = async () =>
          (await browserOf(home))
            .filter(({ arguments: given }) => given.includes(basename(other)))
            .map(({ pid }) => pid);
        const before = await pids();
        const first = await signIn(moodle, home, env);
        assert.equal(first.code, 0, first.said);
        assert.match(first.said, /perhaps still open/);
        assert.deepEqual(profileFolders(home), [other]);
        assert.deepEqual(await pids(), before, "still running");
        writeFileSync(go, "");
        const { code, said } = await second;
        assert.equal(code, 0, said);
        assert.doesNotMatch(said, /temporary profile/);
        await assertNothingComesBack(home);
      }),
    ),

    t.test("closed by the user", (t) =>
      trial(t, async (moodle, home) => {
        const { code, said } = await signIn(moodle, home, {});
        assert.equal(code, 1);
        assert.match(said, /window was closed/);
        await assertNothingComesBack(home);
      }),
    ),

    t.test("cancelled", (t) =>
      trial(t, async (moodle, home) => {
        // Not signed in yet: the command waits for the user.
        const env = { FAKE_PAGE: `${moodle.url}/login/index.php` };
        const { code, said } = await signIn(moodle, home, env, /window opens/);
        assert.equal(code, 1);
        assert.match(said, /Cancelled/);
        await assertNothingComesBack(home);
      }),
    ),

    t.test("says it, and keeps the session, when a program stays", (t) =>
      trial(t, async (moodle, home) => {
        const go = join(home.folder, "go");
        const signingIn = signIn(moodle, home, {
          ...(await session(moodle)),
          FAKE_WAIT: go,
          FAKE_STUCK: "1",
        });
        await until(() => profileFolders(home).length > 0, "the profile");
        const [profile = ""] = profileFolders(home);
        // They have nothing to do with the browser, even the one that has the
        // same program as this one: they look at its folder.
        const waits = "setInterval(() => {}, 1000)";
        const loop = "while :; do sleep 1; done";
        const strangers = [
          spawn(process.execPath, ["-e", waits, join(profile, "Default")]),
          spawn("/bin/sh", ["-c", `${loop} # b --user-data-dir=${profile}`]),
          spawn("/bin/sh", ["-c", loop, "x", `--user-data-dir=${profile}`]),
        ];
        writeFileSync(go, "");
        const { code, said } = await signingIn;
        assert.equal(code, 0, said);
        assert.ok(existsSync(profile));
        assert.match(said, /could not be erased.*Signed in/s);
        const [closing] = closingsOf(home);
        assert.deepEqual(closing?.late.sort(), ["another", "last"]);
        assert.deepEqual(closing?.stopped, ["last"]);
        for (const { exitCode, signalCode } of strangers) {
          assert.deepEqual([exitCode, signalCode], [null, null], "left alone");
        }
        assert.ok(said.includes(profile), said);
        const refused = await home.fail(["signout"]);
        assert.ok(refused.includes(profile), refused);
        // Once it has ended, nothing is in the way any more.
        await endAll(profile);
        assert.ok(existsSync(profile));
        await home.run(["signout"]);
        assert.deepEqual(profileFolders(home), []);
      }),
    ),
  ]);
});

test("only what is certainly a program of the browser is stopped", () => {
  const name = "browser-12-Ab12Cd";
  const systems = {
    linux: {
      paths: ["/opt/google/chrome/chrome ", "/opt/x/chrome_crashpad_handler "],
      own: [
        `/opt/google/chrome/chrome --type=gpu-process --user-data-dir=/a é/${name} --x`,
        `/opt/x/chrome_crashpad_handler --database=/a b/${name}/crashes --url=`,
      ],
      others: [
        "/opt/google/chrome/chrome --user-data-dir=/home/me/.config/chrome",
        `/opt/google/chrome/chrome /a/${name}/index.html`,
        `/opt/google/chrome/chrome --user-data-dir=/home/me /a/${name}`,
        `/opt/google/chrome/chrome --user-data-dir=/home/me file:///a/${name}`,
        `/opt/google/chrome/chrome --user-data-dir=/home/me --x /a/${name}`,
        `/opt/google/chrome/chrome --user-data-dir=/a/${name}x`,
        `/opt/google/chrome/chrome --user-data-dir=/a/x${name}`,
        `/opt/google/chrome/chrome --user-data-dir=/a/${name}/Default`,
        `/opt/google/chrome/chrome --user-data-dir=/b --log=/a/${name}`,
        `/opt/google/chrome/chrome2 --user-data-dir=/a/${name}`,
        `/usr/bin/grep -r -- --user-data-dir=/a/${name} /opt/google/chrome`,
        `bash -c /opt/google/chrome/chrome --user-data-dir=/a/${name}`,
        `vim /a/${name}/Default/Preferences`,
      ],
    },
    darwin: {
      paths: ["/Applications/Google Chrome.app/"],
      own: [
        `/Applications/Google Chrome.app/Contents/Frameworks/x/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer) --type=renderer --user-data-dir=/private/var/a b/${name} --y`,
        `/Applications/Google Chrome.app/Contents/x/chrome_crashpad_handler --monitor-self --database=/var/${name}/crashes --url=`,
      ],
      others: [
        `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer`,
        `/Applications/Notes.app/Contents/MacOS/Notes /var/${name}`,
        `/usr/bin/open -a /Applications/Google Chrome.app/ --args --user-data-dir=/var/${name}`,
      ],
    },
    win32: {
      paths: ["C:\\Users\\Zoé\\Chrome\\chrome.exe "],
      own: [
        `"C:\\Users\\Zoé\\Chrome\\chrome.exe" --type=renderer --user-data-dir="D:\\a b\\${name}" /prefetch:4`,
        `C:\\Users\\Zo\uFFFD\\Chrome\\chrome.exe --type=x "--user-data-dir=D:\\a b\\${name}"`,
        `"C:\\Users\\Zoé\\Chrome\\chrome.exe" --database=D:\\a\\${name}\\crashes --x`,
      ],
      others: [
        `"C:\\Windows\\notepad.exe" D:\\a\\${name}\\file`,
        `"C:\\Windows\\cmd.exe" /c chrome.exe --user-data-dir=D:\\a\\${name}`,
        `"C:\\Users\\Zoé\\Chrome\\chrome.exe" --profile-directory=Default`,
        `"C:\\Users\\Zoé\\Chrome\\chrome.exe" --user-data-dir="D:\\me" D:\\a\\${name}`,
      ],
    },
  };
  for (const { paths, own, others } of Object.values(systems)) {
    for (const command of own) {
      assert.ok(isOfBrowser(command, paths, name), command);
      assert.ok(!isOfBrowser(command, [], name), "the browser is not known");
    }
    for (const command of others) {
      assert.ok(!isOfBrowser(command, paths, name), command);
    }
  }
});

test("the programs of a browser are known by its path", () => {
  const none = "/none/Google Chrome.app/Contents/MacOS/Google Chrome";
  assert.deepEqual(pathsOf(none, undefined, "darwin"), []);
  assert.deepEqual(pathsOf(none, undefined, "win32"), []);
  assert.deepEqual(pathsOf(none, undefined, "linux"), []);
  // A script that starts one is not in the folder of an application.
  assert.deepEqual(pathsOf(process.execPath, undefined, "darwin"), []);
  assert.ok(
    pathsOf(process.execPath, undefined, "win32").includes(
      `${process.execPath} `,
    ),
  );
  if (process.platform === "linux") {
    const folder = dirname(process.execPath);
    assert.deepEqual(pathsOf("/usr/bin/a-script", process.pid), [
      `${process.execPath} `,
      `${folder}/chrome_crashpad_handler `,
      `${folder}/msedge_crashpad_handler `,
    ]);
  }
});

test("a number that now belongs to another program stops nothing", async (t) => {
  const waits = "console.log('ready'); setInterval(() => {}, 1000)";
  const start = async () => {
    const child = spawn(process.execPath, ["-e", waits, "it's this one"]);
    t.after(() => child.kill("SIGKILL"));
    await once(child.stdout, "data");
    return child;
  };
  const answer = (stdout: string) => ({ code: 0, stdout, stderr: "" });
  const soon = () => AbortSignal.timeout(10_000);
  const isRunning = ({ exitCode, signalCode }: ChildProcess) =>
    exitCode === null && signalCode === null;

  // macOS, where the system is asked again.
  const child = await start();
  const program = { pid: child.pid ?? 0, startedAt: "", command: "it --a" };
  for (const again of [
    async () => answer("another --a\n"),
    async () => answer(""),
    async () => null,
    // Too old to be believed.
    () => sleep(1_100, answer("it --a\n")),
  ]) {
    await stopPrograms([program], "darwin", again);
    await sleep(50);
    assert.ok(isRunning(child), `${again}`);
  }
  const closed = once(child, "close", { signal: soon() });
  await stopPrograms([program], "darwin", async () => answer("it --a \n"));
  await closed;
  assert.equal(child.signalCode ?? "SIGKILL", "SIGKILL");
  // It has ended: nothing to stop, and no failure.
  await stopPrograms([program], "darwin", async () => answer("it --a\n"));

  if (process.platform === "linux") {
    const child = await start();
    const list = (await listPrograms()) ?? "";
    const [own] = programsWith("it's this one", list).filter(
      ({ pid }) => pid === child.pid,
    );
    assert.ok(own);
    await stopPrograms([{ ...own, command: "another" }]);
    await sleep(50);
    assert.ok(isRunning(child));
    const closed = once(child, "close", { signal: soon() });
    await stopPrograms([own]);
    await closed;
  }

  // Windows holds the program, then compares when it started.
  const scripts: string[] = [];
  const run = async (_: string, args: string[]) => {
    scripts.push(args.at(-1) ?? "");
    return answer("");
  };
  const [listed] = programsWith(
    "browser-1-Ab",
    'System\r\n12 639000000000000000 "C:\\b.exe" --a="D:\\browser-1-Ab"\r\n4  \r\n',
  );
  assert.deepEqual(listed, {
    pid: 12,
    startedAt: "639000000000000000",
    command: '"C:\\b.exe" --a="D:\\browser-1-Ab"',
  });
  await stopPrograms([], "win32", run);
  assert.equal(scripts.length, 0, "PowerShell is not even started");
  const unknown = { pid: 34, startedAt: "", command: "'; exit" };
  await stopPrograms([listed, unknown], "win32", run);
  assert.match(scripts[0] ?? "", /in '12:639000000000000000', '34:0'\)/);
  assert.doesNotMatch(scripts[0] ?? "", /exit|b\.exe/, "only numbers");
});

test("a name is looked for in the arguments of every program", async (t) => {
  const name = `browser-${process.pid}-Ab12`;
  const answer = (code: number | null, stdout = "") => ({
    code,
    stdout,
    stderr: "",
  });
  const cases: [Result | null, boolean][] = [
    [answer(0, `ps\nbrowser --user-data-dir=/a b/${name} about:blank\n`), true],
    [answer(0, `browser --database=/a b/${name}/crashes\n`), true],
    [answer(0, "ps\nbrowser --user-data-dir=/a b/browser-1-Ab12\n"), false],
    // The system does not tell: nothing can be promised.
    [answer(0), true],
    [answer(1, "ps\n"), true],
    [answer(null, "ps\n"), true],
    [null, true],
  ];
  for (const platform of ["darwin", "win32"] as const) {
    for (const [result, expected] of cases) {
      const list = await listPrograms(platform, async () => result);
      assert.equal(
        isInUse(name, list),
        expected,
        `${platform} ${JSON.stringify(result)}`,
      );
    }
    const failing = () => Promise.reject(new Error("refused"));
    assert.ok(isInUse(name, await listPrograms(platform, failing)));
  }

  // The real list of this computer.
  assert.equal(isInUse(name, await listPrograms()), false);
  const waits = "console.log('ready'); setInterval(() => {}, 1000)";
  const child = spawn(process.execPath, ["-e", waits, `/a b/${name}`]);
  t.after(() => child.kill());
  await once(child.stdout, "data");
  assert.equal(isInUse(name, await listPrograms()), true);
  child.kill();
  await once(child, "close");
  assert.equal(isInUse(name, await listPrograms()), false);
});

test("a Linux that shows no program does not say that none is left", async (t) => {
  const restore = () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  };
  t.after(restore);
  const refuse = () => {
    throw new Error("refused");
  };
  // Some computers hide the others, or give no access to `/proc` at all.
  for (const [readFolder, readFile] of [
    [() => [], refuse],
    [() => ["self", "version"], refuse],
    [() => ["1", "2"], refuse],
    [() => ["1", "2"], () => ""],
    [refuse, refuse],
  ] as const) {
    t.mock.method(fs, "readdirSync", readFolder);
    t.mock.method(fs, "readFileSync", readFile);
    syncBuiltinESMExports();
    assert.ok(isInUse("browser-1-Ab12", await listPrograms("linux")));
    restore();
  }
});

test("one list of the programs is enough for all the profiles", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-profiles-"));
  t.after(() => rmSync(folder, { recursive: true }));
  const leave = (pid: number | undefined, name: string) => {
    const profile = join(folder, `browser-${pid}-${name}`);
    mkdirSync(join(profile, "Default"), { recursive: true });
    writeFileSync(join(profile, "Default", "Visited"), "");
    return profile;
  };
  /** Signs out on a system whose list is this one. */
  const remove = async (list: () => Result | null | Promise<Result>) => {
    let lists = 0;
    const left = await removeProfiles(folder, "win32", async () => {
      lists += 1;
      return list();
    });
    assert.deepEqual(left.filter(existsSync), left, "what is named is there");
    return { left: left.sort(), lists };
  };
  const answer = (code: number | null, stdout = "") => ({
    code,
    stdout,
    stderr: "",
  });
  // No system gives such a number to a program.
  const DEAD = 99_999_999;

  // Nothing to look for: PowerShell is not even started.
  assert.deepEqual(await remove(() => null), { left: [], lists: 0 });
  const open = leave(process.pid, "open");
  assert.deepEqual(await remove(() => null), { left: [open], lists: 0 });

  // The system does not tell: they all stay, and are all named.
  const names = ["one", "two", "three"];
  const alone = names.map((name) => leave(DEAD, name));
  const all = [open, ...alone].sort();
  for (const list of [
    () => null,
    () => answer(0),
    () => answer(1, "ps\n"),
    () => answer(null, "ps\n"),
    () => Promise.reject(new Error("refused")),
  ]) {
    assert.deepEqual(await remove(list), { left: all, lists: 1 }, `${list}`);
  }

  // Whoever could open a browser has ended before the list is asked for. This
  // one ends during it: its browser may have come too late to be listed.
  const waits = "console.log('ready'); setInterval(() => {}, 1000)";
  const opener = spawn(process.execPath, ["-e", waits]);
  t.after(() => opener.kill());
  await once(opener.stdout, "data");
  const late = leave(opener.pid, "late");
  const [used = "", ...unused] = alone;
  const { left, lists } = await remove(async () => {
    assert.ok(alone.every(existsSync), "nothing is erased before");
    opener.kill();
    await once(opener, "close");
    return answer(0, `browser --user-data-dir=/a b/${basename(used)}\n`);
  });
  assert.deepEqual(left, [open, late, used].sort());
  assert.equal(lists, 1);
  assert.ok(!unused.some(existsSync), "the others are erased");
});
