import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
import { basename, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { removeProfiles } from "../src/browser.ts";
import type { Result } from "../src/keychain.ts";
import { isInUse, listPrograms } from "../src/programs.ts";
import { cli, type Home } from "./agent.ts";
import { browserGone, profileFolders, trial } from "./desktop.ts";
import { Browser } from "./fake-moodle/browser.ts";
import type { FakeMoodle } from "./fake-moodle/server.ts";
import { endAll } from "./system.ts";

const fake = fileURLToPath(new URL("fake-browser.ts", import.meta.url));

/** One file to start, like a real one: Windows cannot do that with a script. */
const onUnix = {
  skip: process.platform === "win32" && "Windows cannot start a fake browser",
};

/** Signs in with the fake browser, and gives up once the command says this. */
async function signIn(
  moodle: FakeMoodle,
  home: Home,
  env: NodeJS.ProcessEnv,
  cancelAt?: RegExp,
) {
  const program = join(home.folder, "browser");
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
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let said = "";
  let isCancelled = false;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (text) => {
      said += text;
      // Only once: the second time is a stop by force.
      if (!isCancelled && cancelAt?.test(said)) {
        isCancelled = child.kill("SIGINT");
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
        const env = { ...(await session(moodle)), FAKE_END: "60000" };
        const { code, said } = await signIn(moodle, home, env);
        assert.equal(code, 0, said);
        const [profile] = profileFolders(home);
        assert.ok(profile);
        assert.match(said, /could not be erased.*Signed in/s);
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
