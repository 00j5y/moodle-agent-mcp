import assert from "node:assert/strict";
import childProcess, { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  eraseOnceUnused,
  helpersOf,
  isHelper,
  removeProfiles,
  Browser as WindowsBrowser,
  withoutOthers,
} from "../src/browser.ts";
import type { Result, Run } from "../src/keychain.ts";
import {
  isIn,
  isInUse,
  isOlder,
  LIST,
  listPrograms,
  programsWith,
  stopPrograms,
  stopScript,
} from "../src/programs.ts";
import { Vault } from "../src/vault.ts";
import { cli, type Home } from "./agent.ts";
import {
  browserGone,
  browserOf,
  closingsOf,
  profileFolders,
  shown,
  trial,
} from "./desktop.ts";
import { Browser } from "./fake-moodle/browser.ts";
import type { FakeMoodle } from "./fake-moodle/server.ts";
import {
  anyPowershell,
  endAll,
  freeze,
  running,
  until,
  withPowershell,
} from "./system.ts";

const CRASHES = "crashpad-handler";
const isLinux = process.platform === "linux";
const isMac = process.platform === "darwin";
const fake = fileURLToPath(new URL("fake-browser.ts", import.meta.url));

/** One file to start, like a real one: Windows cannot do that with a script. */
const onUnix = {
  skip: process.platform === "win32" && "Windows cannot start a fake browser",
};

/** What can happen to the vault while the browser closes, and how to undo it. */
const TROUBLES = {
  "when another command holds it": {
    start: (home: Home) => {
      const db = new DatabaseSync(home.file("vault.db"));
      db.exec("BEGIN EXCLUSIVE");
      return () => db.close();
    },
    cause: /Another moodle-agent-mcp command is using the data/,
  },
  "when it cannot be read": {
    start: (home: Home) => replaceFile(home.file("vault.db"), "damaged"),
    cause: /was damaged or changed/,
  },
  "when its key has gone": {
    start: (home: Home) => replaceFile(home.file("vault.key")),
    cause: /encryption key .* is no longer where it was/,
  },
};

function replaceFile(path: string, content?: string): () => void {
  renameSync(path, `${path}-kept`);
  if (content) writeFileSync(path, content.repeat(1_000), { mode: 0o600 });
  return () => renameSync(`${path}-kept`, path);
}

const vaultOf = (home: Home) =>
  new Vault(home.file("vault.db"), home.file("vault.key"));

const applicationIn = (home: Home) =>
  join(home.folder, "Fake Browser.app", "Contents");
const helperIn = (home: Home) =>
  join(applicationIn(home), "Frameworks", "helper");

/**
 * Signs in with the fake browser. Once the command says this, sends it a signal:
 * by default, as a user who gives up. With FAKE_LAUNCHER, what is started goes
 * on until the browser has ended, instead of giving it its place.
 */
async function signIn(
  moodle: FakeMoodle,
  home: Home,
  env: NodeJS.ProcessEnv,
  stopAt?: RegExp,
  signal: NodeJS.Signals | (() => unknown) = "SIGINT",
) {
  // On macOS, a browser is an application, that holds its other programs.
  const application = applicationIn(home);
  mkdirSync(join(application, "MacOS"), { recursive: true });
  const program = join(application, "MacOS", "browser");
  writeFileSync(
    program,
    `#!/bin/sh
[ -n "$FAKE_LAUNCHER" ] || exec "${process.execPath}" "${fake}" "$@"
"${process.execPath}" "${fake}" "$@"
exit $?
`,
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
        ...(isMac && { FAKE_PATH: helperIn(home) }),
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
        isStopped = true;
        if (typeof signal === "string") child.kill(signal);
        else signal();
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
  // For a computer out of reach: what came of each one, and no path.
  const report = shown(closing);
  for (const type of expected) assert.ok(report.includes(`${type} stopped`));
  assert.ok(
    closing.rounds.every(({ isAnswered }) => isAnswered),
    report,
  );
  assert.doesNotMatch(report, /[\\/]/);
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

    t.test("does not say it is signed in once signed out", (t) =>
      trial(t, async (moodle, home) => {
        // Five seconds for the browser, then five more for its program.
        const env = {
          ...(await session(moodle)),
          FAKE_STUCK: "1",
          FAKE_DEAF: "1",
        };
        let erased: ReturnType<Vault["erase"]> | undefined;
        let signedOut: ReturnType<Home["try"]> | undefined;
        const { code, said } = await signIn(
          moodle,
          home,
          env,
          /slow to close/,
          () => {
            // A slow computer can take longer to start a command than this
            // browser to end: what the command does first is done at once.
            erased = vaultOf(home).erase();
            signedOut = home.try(["signout"]);
          },
        );
        assert.equal(await erased, null);
        assert.ok(await signedOut);
        assert.equal(code, 1, said);
        assert.match(said, /Not signed in: another command erased/);
        assert.doesNotMatch(said, /Signed in\./);
        assertStopped(home, "last");
        assert.match(await home.ask("connection_status"), /^Not configured/);
        await assertNothingComesBack(home);
      }),
    ),

    t.test("does not say it is signed in to another site", (t) =>
      trial(t, async (moodle, home) => {
        const site = "https://moodle.example.org";
        let replaced: Promise<boolean> | undefined;
        const { code, said } = await signIn(
          moodle,
          home,
          { ...(await session(moodle)), FAKE_STUCK: "1", FAKE_DEAF: "1" },
          /slow to close/,
          () => {
            // As the sign-in of another command would, but at once.
            replaced = vaultOf(home).update(({ session }) => {
              if (session) session.site = site;
            });
          },
        );
        assert.ok(await replaced);
        assert.equal(code, 1, said);
        assert.match(said, /another command erased or replaced the session/);
        assert.doesNotMatch(said, /Signed in\./);
        const kept = await vaultOf(home).read();
        assert.equal(kept.session?.site, site, "the other one is still there");
        await assertNothingComesBack(home);
      }),
    ),

    ...Object.entries(TROUBLES).map(([name, { start, cause }]) =>
      t.test(`says that the session is saved but not checked, ${name}`, (t) =>
        trial(t, async (moodle, home) => {
          let stop = () => {};
          const { code, said } = await signIn(
            moodle,
            home,
            // Its programs then take five more seconds: enough to act.
            { ...(await session(moodle)), FAKE_STUCK: "1", FAKE_DEAF: "1" },
            /slow to close/,
            () => {
              stop = start(home);
            },
          );
          stop();
          assert.equal(code, 1, said);
          assert.match(said, /session was saved.*could not be checked/);
          assert.match(said, /\bstatus\b/, "how to know more");
          assert.match(said, cause);
          assert.doesNotMatch(said, /Signed in\./);
          // It was the truth.
          const status = await home.ask("connection_status");
          assert.match(status, /session .*: active/);
          await assertNothingComesBack(home);
        }),
      ),
    ),

    t.test("in a folder that a link leads to", (t) =>
      trial(t, async (moodle, home) => {
        const real = join(home.folder, "real");
        const link = join(home.folder, "link");
        mkdirSync(real);
        symlinkSync(real, link);
        const inHome = new RegExp(`^${home.folder}(?=/|$)`);
        for (const [name, value] of Object.entries(home.env)) {
          home.env[name] = value?.replace(inHome, link);
        }
        const others = ["renderer", CRASHES];
        const { code, said } = await signIn(moodle, home, {
          ...(await session(moodle)),
          FAKE_PROGRAMS: others.join(","),
          FAKE_STUCK: "1",
          FAKE_REAL: "1",
        });
        assert.equal(code, 0, said);
        assert.ok(closingsOf(home)[0]?.profile.startsWith(link));
        assertStopped(home, ...others);
        assert.deepEqual(await browserOf(home), [], "none is left");
        await assertNothingComesBack(home);
      }),
    ),

    t.test("started by a script that waits for it", (t) =>
      trial(t, async (moodle, home) => {
        const others = ["renderer", CRASHES];
        const { code, said } = await signIn(moodle, home, {
          ...(await session(moodle)),
          FAKE_LAUNCHER: "1",
          FAKE_PROGRAMS: others.join(","),
          FAKE_DEAF: "others",
        });
        assert.equal(code, 0, said);
        assert.match(said, /slow to close.*Signed in/s);
        // Stopping the script does not stop the browser, that ends after them.
        const [closing] = closingsOf(home);
        assert.deepEqual(
          closing?.late.sort(),
          ["another (main)", ...others].sort(),
        );
        assert.deepEqual(closing?.stopped.sort(), others.sort());
        assert.deepEqual(await browserOf(home), [], "none is left");
        await assertNothingComesBack(home);
      }),
    ),

    t.test(
      "stops nothing when the browser is not known for certain",
      { skip: !isLinux && "only Linux has to ask which one it is" },
      (t) =>
        trial(t, async (moodle, home) => {
          const go = join(home.folder, "go");
          const signingIn = signIn(moodle, home, {
            ...(await session(moodle)),
            FAKE_LAUNCHER: "1",
            FAKE_NAMELESS: "1",
            FAKE_STUCK: "1",
            FAKE_WAIT: go,
          });
          await until(() => profileFolders(home).length > 0, "the profile");
          const [profile = ""] = profileFolders(home);
          // Another one, with the same program as the script.
          const stranger = spawn(
            "/bin/sh",
            ["-c", "while :; do sleep 1; done", `--user-data-dir=${profile}`],
            { argv0: "/bin/sh --type=x" },
          );
          writeFileSync(go, "");
          const { code, said } = await signingIn;
          assert.equal(code, 0, said);
          assert.match(said, /could not be erased.*Signed in/s);
          assert.ok(said.includes(profile), said);
          assert.deepEqual(closingsOf(home)[0]?.stopped, []);
          assert.equal(stranger.exitCode ?? stranger.signalCode, null);
          assert.equal((await browserOf(home)).length, 2, "left alone");
          await endAll(profile);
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
        // They have nothing to do with this window, even the usual browser of
        // the user, that has the same program: they look at its folder.
        const waits = "setInterval(() => {}, 1000)";
        const loop = "while :; do sleep 1; done";
        const own = `--user-data-dir=${home.folder}`;
        const usual = async () =>
          (await running("--type=usual")).filter(({ arguments: given }) =>
            given.includes(profile),
          );
        const strangers = [
          spawn(process.execPath, ["-e", waits, "--", own, `./${profile}`]),
          spawn(process.execPath, [
            "-e",
            waits,
            `what is --type=x --user-data-dir=${profile} please`,
          ]),
          spawn(process.execPath, ["-e", waits, join(profile, "Default")]),
          spawn("/bin/sh", ["-c", `${loop} # b --user-data-dir=${profile}`]),
          spawn("/bin/sh", ["-c", loop, "x", `--user-data-dir=${profile}`]),
          // It hands what it was given on to its other programs, as an option.
          spawn(process.execPath, [
            "-e",
            `const [, argv0, ...given] = process.argv;
require("node:child_process").spawn(process.execPath, given, { argv0 })`,
            isMac ? helperIn(home) : process.execPath,
            fake,
            "--type=usual",
            own.replace(home.folder, profile),
          ]),
        ];
        await until(
          async () => (await usual()).length > 1,
          "the other program of a browser",
        );
        writeFileSync(go, "");
        const { code, said } = await signingIn;
        assert.equal(code, 0, said);
        assert.ok(existsSync(profile));
        assert.match(said, /could not be erased.*Signed in/s);
        const [closing] = closingsOf(home);
        assert.deepEqual(closing?.late.sort(), [
          "another (main)",
          "another (not a browser)",
          "another (usual)",
          "another (x)",
          "last",
        ]);
        assert.deepEqual(closing?.stopped, ["last"]);
        for (const { exitCode, signalCode } of strangers) {
          assert.deepEqual([exitCode, signalCode], [null, null], "left alone");
        }
        assert.equal((await usual()).length, 2, "and what they started");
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

test("only what is certainly another program of the window is stopped", () => {
  const name = "browser-12-Ab12Cd";
  const linux = "/opt/google/chrome/chrome";
  const sandbox = `/opt/google/chrome/chrome-sandbox ${linux}`;
  const crashes = "/opt/google/chrome/chrome_crashpad_handler";
  const mac = "/Applications/Google Chrome.app/Contents";
  const macMain = `${mac}/MacOS/Google Chrome`;
  const macHelper = `${mac}/Frameworks/x/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer)`;
  const windows = '"C:\\Users\\Zoé\\Chrome\\chrome.exe"';
  const systems: {
    platform: NodeJS.Platform;
    helpers: string[];
    folders: string[];
    own: (profile: string) => string[];
    others: (profile: string) => string[];
  }[] = [
    {
      platform: "linux",
      helpers: [`${linux} --type=`, `${sandbox} --type=`, `${crashes} `],
      folders: ["/p", "/home/zoé/a  b", '/a "b"', "/a ", "/a --b", "/a\nb"],
      own: (profile) => [
        // Written again by the browser, as one text, or as they were given.
        `${linux} --type=renderer --a=, --user-data-dir=${profile} --x`,
        `${linux} --type=zygote --user-data-dir=${profile}`,
        `${linux}\0--type=utility\0--user-data-dir=${profile}\0--x`,
        `${sandbox} --type=zygote --user-data-dir=${profile} --x`,
        `${crashes}\0--monitor-self\0--database=${profile}/crashes\0--x=a b`,
        `${crashes} --monitor-self --database=${profile}/crashes --x`,
      ],
      others: (profile) => [
        // The main one of this window, and any other main one.
        `${linux} --incognito --user-data-dir=${profile} about:blank`,
        `${linux}\0--incognito\0--user-data-dir=${profile}\0about:blank`,
        `${linux} --user-data-dir=/home/me/.config/x file://${profile}`,
        `${linux} --user-data-dir=/home/me/x --app=file://${profile} `,
        `${linux} https://x.test/?q=%20--user-data-dir=${profile}`,
        `${linux} --profile-directory=Default --load-extension=${profile}`,
        `${linux} --user-data-dir=/home/me/x ~${profile}`,
        `${linux} --user-data-dir=/home/me/x ..${profile}`,
        `${linux} --user-data-dir=/home/me/x ${profile.slice(1)}`,
        `${linux} --user-data-dir=/home/me/x ./${name}`,
        `${linux} --user-data-dir=/home/me/x ${profile}`,
        `${linux} --user-data-dir=/home/me/x mailto:a@b?x=${profile}`,
        `${linux} --user-data-dir=/home/me/x about:blank?/${name}`,
        `${linux} --user-data-dir=/home/me/x -x=${profile}`,
        `${linux} --disk-cache-dir=${profile}`,
        `${linux} x --user-data-dir=${profile} --user-data-dir=/home/me/x`,
        `${linux} what is « --user-data-dir=${profile} » please`,
        `${linux} what is --type=renderer --user-data-dir=${profile} please`,
        `${linux}\0--app=x --type=renderer\0--user-data-dir=${profile}`,
        // Another one of another browser.
        `${linux} --type=renderer --user-data-dir=/home/me/x`,
        `${linux} --type=renderer --user-data-dir=${profile}x`,
        `${linux} --type=renderer --user-data-dir=/x${profile}`,
        `${linux} --type=renderer --user-data-dir=${profile}/Default`,
        `${linux} --type=renderer --user-data-dir=/home/me/${name}`,
        `${linux} --type=renderer --js-flags=--user-data-dir=${profile} --x`,
        `${linux} --type=x --y=a --user-data-dir=${profile} --user-data-dir=/x`,
        `${linux} --type=x --user-data-dir=${profile} --y --user-data-dir=/x`,
        `${linux} --type=x --user-data-dir=/x --y=a --user-data-dir=${profile}`,
        `${linux}\0--type=renderer\0--y=a --user-data-dir=${profile} \0--x`,
        `${crashes}\0--database=/x\0--y=a --database=${profile}/crashes`,
        `${crashes}\0--database=${profile}x/crashes`,
        `${crashes}\0--user-data-dir=/x\0--database=${profile}/crashes`,
        `${sandbox} --user-data-dir=${profile}`,
        // Not a browser.
        `/usr/bin/bash -c ${linux} --type=x --user-data-dir=${profile}`,
        `/usr/bin/bash\0-c\0x\0--type=x\0--user-data-dir=${profile}`,
        `${linux}-old --type=x --user-data-dir=${profile}`,
        `/tmp/x${linux} --type=x --user-data-dir=${profile}`,
        `strace ${linux} --type=x --user-data-dir=${profile}`,
        `vim ${profile}/Default/Preferences`,
      ],
    },
    {
      platform: "darwin",
      helpers: [`${mac}/Frameworks/`],
      folders: ["/var/folders/x", "/Users/zoé/Library/Application Support"],
      own: (profile) => [
        `${macHelper} --type=renderer --user-data-dir=${profile} --y`,
        `${mac}/Frameworks/x/Helpers/chrome_crashpad_handler --monitor-self --database=${profile}/crashes --url=`,
      ],
      others: (profile) => [
        `${macMain} --user-data-dir=${profile} about:blank`,
        `${macMain} --user-data-dir=/Users/me/x ${profile}`,
        `${macMain} --user-data-dir=/Users/me/x ${profile.slice(1)}`,
        `${macMain} what is --type=renderer --user-data-dir=${profile} please`,
        `${macMain} --type=renderer --user-data-dir=${profile}`,
        `${macMain} ${mac}/Frameworks/ --user-data-dir=${profile}`,
        `${macHelper} --type=renderer --user-data-dir=/Users/me/x`,
        `/Applications/Google Chrome.app.bak/Contents/Frameworks/x --type=x --user-data-dir=${profile}`,
        `/Applications/Notes.app/Contents/MacOS/Notes ${profile}`,
        `/usr/bin/open -a ${macMain} --args --user-data-dir=${profile}`,
      ],
    },
    {
      platform: "win32",
      helpers: ["C:\\Users\\Zoé\\Chrome\\chrome.exe --type="],
      folders: ["D:\\p", "C:\\Users\\Zoé 😀\\a b", "D:\\a --b"],
      own: (profile) => [
        `${windows} --type=renderer --user-data-dir="${profile}" /prefetch:4`,
        `${windows} --type=crashpad-handler "--user-data-dir=${profile}" /prefetch:4 "--database=${profile}\\Crashpad" "--metrics-dir=${profile}"`,
        `${windows} --type=x "--database=${profile}\\crashes" --y`,
        `${windows.toUpperCase()}  --type=x --user-data-dir="${profile}"`,
        // As PowerShell writes the accents.
        `${windows} --type=x "--user-data-dir=${profile}"`.replace(
          /[^ -~]/g,
          "\uFFFD",
        ),
      ],
      others: (profile) => [
        `${windows} --incognito --user-data-dir="${profile}" about:blank`,
        `${windows} --user-data-dir="D:\\me" "${profile}"`,
        `${windows} --user-data-dir="D:\\me" \\\\srv\\p\\${name}`,
        `${windows} --user-data-dir="D:\\me" .\\p\\${name}`,
        `${windows} --user-data-dir="D:\\me" "..\\p\\${name}"`,
        `${windows} --single-argument https://x.test/ --user-data-dir=${profile}`,
        `${windows} --user-data-dir="D:\\me" -- "x --user-data-dir=${profile}"`,
        `${windows} -- --type=x "--user-data-dir=${profile}"`,
        `${windows} "x --type=x" "--user-data-dir=${profile}"`,
        `${windows} --type=x --y="a --user-data-dir=${profile} b"`,
        `${windows} --type=x "--y=\\"a\\" --user-data-dir=${profile} b"`,
        `${windows} --type=x "--y=\\" --user-data-dir=${profile} b"`,
        `${windows} --type=x "--user-data-dir=${profile}x"`,
        `${windows} --type=x "--user-data-dir=D:\\me" "--database=${profile}\\crashes"`,
        `"C:\\Windows\\notepad.exe" ${profile}\\file`,
        `"C:\\Windows\\cmd.exe" /c chrome.exe --type=x "--user-data-dir=${profile}"`,
      ],
    },
  ];
  for (const { platform, helpers, folders, own, others } of systems) {
    for (const folder of folders) {
      const profile = `${folder}${platform === "win32" ? "\\" : "/"}${name}`;
      const known = (command: string, from = helpers, profiles = [profile]) =>
        isHelper(command.replaceAll("\n", " "), from, profiles, platform);
      for (const command of own(profile)) {
        assert.ok(known(command), command);
        assert.ok(known(command, helpers, ["/link", profile]), "its real path");
        assert.ok(!known(command, []), "the browser is not known");
      }
      for (const command of others(profile)) {
        assert.ok(!known(command), command);
      }
    }
  }
});

test("those of a browser that is still open are left alone", () => {
  const name = "browser-12-Ab12Cd";
  /** Each program, its parent and when it started, then those to stop. */
  const stopped = (
    platform: NodeJS.Platform,
    programs: [pid: number, parent: number, what: string, startedAt?: string][],
    mains: (number | null)[] = [],
  ) => {
    const all = programs.map(([pid, parent, what, startedAt = "5"]) => {
      const command = what === "another" ? what : `${what} ${name}`;
      return { pid, parent, startedAt, command };
    });
    const helpers = all.filter(({ command }) => command.startsWith("helper"));
    return withoutOthers(helpers, all, name, mains, platform, 50).map(
      ({ pid }) => pid,
    );
  };
  for (const platform of ["linux", "darwin", "win32"] as const) {
    const open = [
      [20, 1, "usual"],
      [21, 20, "helper"],
      [22, 21, "helper"],
    ] satisfies Parameters<typeof stopped>[1];
    assert.deepEqual(stopped(platform, open), [], "the usual one, and below");
    assert.deepEqual(stopped(platform, open, [30, null]), []);
    assert.deepEqual(stopped(platform, open, [20]), [21, 22], "it is ours");
    assert.deepEqual(
      stopped(
        platform,
        [
          [20, 1, "another"],
          [21, 20, "helper"],
        ],
        [20],
      ),
      [],
      "its number has been given again",
    );
    // Neither a circle nor one that is its own parent goes on for ever.
    const circle = [
      [31, 32, "helper"],
      [32, 31, "helper"],
      [33, 33, "helper"],
    ] satisfies Parameters<typeof stopped>[1];
    assert.deepEqual(stopped(platform, circle), []);
  }

  // Ours has ended: the system has taken over those that it had started.
  for (const platform of ["linux", "darwin"] as const) {
    assert.deepEqual(
      stopped(platform, [
        [21, 1, "helper"],
        [22, 21, "helper"],
        [23, 99, "helper"],
        [24, 0, "helper"],
      ]),
      [21, 22],
      "not one whose parent is not known",
    );
  }
  // The session of the user can do it too, above the program that asks.
  const session = [
    [40, 1, "another"],
    [50, 40, "another"],
    [60, 1, "another"],
    [21, 40, "helper"],
    [22, 50, "helper"],
    [23, 60, "helper"],
  ] satisfies Parameters<typeof stopped>[1];
  assert.deepEqual(stopped("linux", session), [21, 22]);
  assert.deepEqual(stopped("darwin", session), [], "macOS has no such thing");
  assert.deepEqual(
    stopped("linux", [
      [40, 1, "usual"],
      [50, 40, "another"],
      [21, 40, "helper"],
    ]),
    [],
    "a browser above it is still a browser",
  );

  // Windows keeps the number of a parent that has ended, and gives it again.
  const windows = (parent: string, child: string) =>
    stopped("win32", [
      [20, 4, "another", parent],
      [21, 20, "helper", child],
      [22, 99, "helper", child],
    ]);
  assert.deepEqual(
    windows("639000000000000002", "639000000000000001"),
    [21, 22],
  );
  for (const [parent, child] of [
    ["639000000000000001", "639000000000000002"],
    ["639000000000000001", "639000000000000001"],
    ["", "639000000000000002"],
    ["639000000000000002", ""],
    ["", ""],
  ] as const) {
    assert.deepEqual(windows(parent, child), [22], `${parent} ${child}`);
  }
});

test("the other programs of a browser are known by its path", async (t) => {
  const none = "/none/Google Chrome.app/Contents/MacOS/Google Chrome";
  assert.deepEqual(helpersOf(none, "/p", "darwin"), []);
  assert.deepEqual(helpersOf(none, "/p", "win32"), []);
  assert.deepEqual(helpersOf(none, "/p", "linux"), []);
  // A script that starts one is not in the folder of an application.
  assert.deepEqual(helpersOf(process.execPath, "/p", "darwin"), []);
  assert.ok(
    helpersOf(process.execPath, "/p", "win32").includes(
      `${process.execPath} --type=`,
    ),
  );
  if (process.platform !== "win32") {
    const folder = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-helpers-"));
    t.after(() => rmSync(folder, { recursive: true }));
    const application = join(folder, "Fake Browser.app", "Contents");
    const program = join(application, "MacOS", "browser");
    mkdirSync(dirname(program), { recursive: true });
    writeFileSync(program, "");
    const known = helpersOf(program, "/p", "darwin");
    assert.equal(known[0], `${application}/Frameworks/`);
    assert.ok(
      known.every((path) => path.endsWith(".app/Contents/Frameworks/")),
    );
  }
  if (isLinux) {
    // Known by the number it writes in its profile, not by what was started.
    const folder = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-helpers-"));
    t.after(() => rmSync(folder, { recursive: true }));
    const waits = "console.log('ready'); setInterval(() => {}, 1000)";
    const start = async (name: string) => {
      const profile = join(folder, name);
      const child = spawn(process.execPath, ["-e", waits, profile]);
      t.after(() => child.kill("SIGKILL"));
      await once(child.stdout, "data");
      return child.pid;
    };
    const known = (name: string, pid?: number) => {
      const profile = join(folder, name);
      mkdirSync(profile);
      if (pid) symlinkSync(`computer-${pid}`, join(profile, "SingletonLock"));
      return helpersOf("/usr/bin/a-script", profile);
    };
    const bin = dirname(process.execPath);
    assert.deepEqual(known("browser-1-Ab", await start("browser-1-Ab")), [
      `${process.execPath} --type=`,
      `${bin}/chrome-sandbox ${process.execPath} --type=`,
      `${bin}/msedge-sandbox ${process.execPath} --type=`,
      `${bin}/chrome_crashpad_handler `,
      `${bin}/msedge_crashpad_handler `,
    ]);
    assert.deepEqual(known("browser-1-No"), [], "it wrote nothing");
    const other = await start("browser-1-Cd");
    assert.deepEqual(known("browser-1-Ef", other), [], "not on this profile");
    assert.deepEqual(known("browser-1-Gh", 99_999_999), [], "it has ended");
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
  const program = {
    pid: child.pid ?? 0,
    parent: 1,
    startedAt: "",
    command: "it --a",
  };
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

  if (process.platform !== "darwin") {
    const child = await start();
    const list = (await listPrograms()) ?? "";
    const [own] = programsWith("it's this one", list).filter(
      ({ pid }) => pid === child.pid,
    );
    assert.ok(own);
    assert.equal(own.parent, process.pid);
    if (isLinux) assert.match(own.command, /\0it's this one$/, "each one ends");
    // Windows tells when each one started: this one had not yet.
    const startedAt = `${BigInt(own.startedAt || 0) - 20_000_000n}`;
    await stopPrograms([{ ...own, startedAt, command: "another" }]);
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
    'System\r\n12 4 639000000000000000 "C:\\b.exe" --a="D:\\browser-1-Ab"\r\n4 0  \r\n',
  );
  assert.deepEqual(listed, {
    pid: 12,
    parent: 4,
    startedAt: "639000000000000000",
    command: '"C:\\b.exe" --a="D:\\browser-1-Ab"',
  });
  await stopPrograms([], "win32", run);
  assert.equal(scripts.length, 0, "PowerShell is not even started");
  const unknown = { pid: 34, parent: 4, startedAt: "", command: "'; exit" };
  await stopPrograms([listed, unknown], "win32", run);
  assert.match(scripts[0] ?? "", /in '12:639000000000000000', '34:0'\)/);
  assert.match(
    scripts[0] ?? "",
    /if \(\[Math\]::Abs\(\$program\.get_StartTime\(\)\.ToUniversalTime\(\)\.Ticks - \[long\]\$ticks\) -lt 10000000\) \{\s+\$program\.Kill\(\)/,
    "stopped only if it started then",
  );
  assert.equal(scripts[0]?.match(/Kill/g)?.length, 1);
  assert.doesNotMatch(scripts[0] ?? "", /exit|b\.exe/, "only numbers");
});

test("on Windows, one answer tells what was stopped and what is left", async () => {
  const program = { pid: 12, parent: 4, startedAt: "639", command: "" };
  const list = '4 0  \r\n56 4 639 "C:\\b.exe" stop 12 over\r\n';
  const said = [
    "stop 12 stopped code= ended=40 end=complete",
    "stop 34 ending code=5 ended= end=decided",
  ].join("\r\n");
  const given: unknown[] = [];
  const stop = (code: number | null, stdout: string) =>
    stopPrograms(
      [program],
      "win32",
      async (_, args, __, timeoutMs) => {
        given.push(timeoutMs, args.at(-1));
        return { code, stdout, stderr: "" };
      },
      9_000,
    );
  const stops = [
    { pid: 12, outcome: "stopped", code: "", end: "complete", endedMs: 40 },
    { pid: 34, outcome: "ending", code: "5", end: "decided", endedMs: null },
  ];
  const full = await stop(0, `${said}\r\n${list}`);
  assert.deepEqual(full.stops, stops);
  assert.deepEqual(
    programsWith("", full.programs ?? "").map(({ pid }) => pid),
    [4, 56],
  );
  // The wait leaves at least as much for the rest, the list included.
  const [timeoutMs, script] = given;
  assert.equal(timeoutMs, 9_000);
  assert.match(`${script}`, /Max\(3000 - \$clock/);
  assert.match(stopScript([program], 1_000.4), /Max\(1000 - \$clock/);
  assert.ok(`${script}`.endsWith(LIST));
  // Cut, or without its list: what is left is not known.
  assert.deepEqual(await stop(null, `${said}\r\n${list}`), {
    stops,
    programs: null,
  });
  assert.deepEqual(await stop(0, `${said}\r\n`), { stops, programs: null });
  assert.deepEqual(await stop(1, ""), { stops: [], programs: null });
  // A line that is not whole tells nothing.
  const cut = await stop(0, "stop 12 stopped code= ended=40 end=comp\r\n4 0 x");
  assert.deepEqual(
    cut.stops.map(({ outcome, end }) => [outcome, end]),
    [["unsure", "unknown"]],
  );
});

test("what stops programs on Windows says what came of each one", {
  ...withPowershell,
  timeout: 90_000,
}, async (t) => {
  const start = async () => {
    const child = spawn(
      process.execPath,
      ["-e", "console.log(1); setInterval(() => {}, 1e3)"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    t.after(() => child.kill("SIGKILL"));
    await once(child.stdout, "data");
    return child;
  };
  const isRunning = ({ exitCode, signalCode }: ChildProcess) =>
    exitCode === null && signalCode === null;
  const home = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-stop-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const env = { ...process.env, HOME: home };
  const says = async (script: string) => {
    const { stdout } = await anyPowershell(script, env);
    return stdout.trim().split(/\r?\n/);
  };
  const children = [await start(), await start(), await start()] as const;
  const [own, frozen, other] = children;
  await freeze([{ pid: frozen.pid ?? 0, parent: 0, arguments: "" }]);
  const started = await says(
    children
      .map(
        ({ pid }) =>
          `([Diagnostics.Process]::GetProcessById(${pid})).StartTime.ToUniversalTime().Ticks`,
      )
      .join("\n"),
  );
  const programs = children.map(({ pid = 0 }, index) => ({
    pid,
    parent: 0,
    startedAt: started[index] ?? "",
    command: "",
  }));
  const [first, second, third] = programs;
  assert.ok(first && second && third);
  // It had not started yet.
  third.startedAt = `${BigInt(third.startedAt) - 20_000_000n}`;
  // No system gives such a number to a program.
  const over = { ...first, pid: 99_999_900 };

  // Windows refuses: nothing is stopped, whatever the reason.
  const script = stopScript([first], 1_000);
  const refusing = (call: string, code: number) =>
    script.replace(
      call,
      () => `& { throw [ComponentModel.Win32Exception]::new(${code}) }`,
    );
  assert.deepEqual(
    [
      ...(await says(refusing("$program.get_Handle()", 5))),
      ...(await says(refusing("$program.Kill()", 5))),
      ...(await says(refusing("$program.Kill()", 87))),
    ],
    [
      `stop ${own.pid} refused code=5 ended= end=unknown`,
      `stop ${own.pid} ending code=5 ended= end=unknown`,
      `stop ${own.pid} refused code=87 ended= end=unknown`,
    ],
  );
  assert.ok(isRunning(own));

  const lines = await says(stopScript([first, second, third, over], 30_000));
  for (const line of lines.slice(0, 2)) {
    assert.match(line, /^stop \d+ stopped code= ended=\d+ end=complete$/);
  }
  assert.deepEqual(lines.slice(2), [
    `stop ${other.pid} another code= ended= end=unknown`,
    `stop ${over.pid} over code= ended= end=absent`,
  ]);
  await until(() => !isRunning(own) && !isRunning(frozen), "their end");
  assert.ok(isRunning(other), "not the one that was meant");

  // As if its exit code was set: only Windows has what can still hold it.
  third.startedAt = started[2] ?? "";
  const last = stopScript([third], 30_000).replace(
    "$program.get_Handle()",
    () => "& { throw [InvalidOperationException]::new() }",
  );
  const [line = ""] = await says(last);
  if (process.platform === "win32") {
    assert.match(line, /^stop \d+ stopped code= ended=\d+ end=complete$/);
    await until(() => !isRunning(other), "its end");
  } else {
    assert.match(line, /^stop \d+ refused code=-\d+ ended= end=unknown$/);
    assert.ok(isRunning(other), "left alone when nothing can hold it");
  }
});

/** Stands in for those of Windows: what each one answers is in its number. */
const ENDINGS = `$said = [Collections.ArrayList]::new()
class Held {
  [int]$Id; [bool]$IsInvalid
  [void] Dispose() { $null = $global:said.Add("freed $($this.Id)") }
}
class Holding {
  [object] Invoke([object]$one, [object[]]$given) {
    if ($given[1]) { throw 'it must not fail for one that has exited' }
    return [Held]@{ Id = $one.Id; IsInvalid = $one.Id -eq 3 }
  }
}
class Ending {
  [int]$Id
  static [Ending] GetProcessById([int]$id) {
    if ($id -eq 8) { throw [ArgumentException]::new() }
    return [Ending]@{ Id = $id }
  }
  [object] get_Handle() {
    if ($this.Id -eq 6) { throw [ComponentModel.Win32Exception]::new(5) }
    throw [InvalidOperationException]::new()
  }
  [DateTime] get_StartTime() {
    $ticks = if ($this.Id -eq 4) { 639000000010000000 } else { 639000000000000000 }
    return [DateTime]::new($ticks, 'Utc')
  }
  [void] Kill() {
    $null = $global:said.Add("asked $($this.Id)")
    if ($this.Id -in 2, 5, 9) { throw [ComponentModel.Win32Exception]::new(5) }
    if ($this.Id -eq 7) { throw [InvalidOperationException]::new() }
  }
  [bool] WaitForExit([int]$ms) {
    if ($this.Id -eq 10) { throw [ComponentModel.Win32Exception]::new(5) }
    return $this.Id -eq 9
  }
  [bool] get_HasExited() { return $this.Id -ne 5 }
  [void] Dispose() { }
}
`;

test("what is left of a program is told from one that is running", {
  ...withPowershell,
  timeout: 60_000,
}, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-ending-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const programs = Array.from({ length: 10 }, (_, index) => ({
    pid: index + 1,
    parent: 0,
    startedAt: "639000000000000000",
    command: "",
  }));
  const script = stopScript(programs, 1_000);
  const real = /^\$holding = .*$/m;
  assert.match(script, real);
  const says = async (holding: string) => {
    const changed = script
      .replace(real, () => `$global:said = $said\n$holding = ${holding}`)
      .replaceAll("[Diagnostics.Process]::", "[Ending]::");
    const { stdout } = await anyPowershell(`${ENDINGS}${changed}\n$said`, {
      ...process.env,
      HOME: home,
    });
    const lines = stdout.trim().split(/\r?\n/);
    return [
      lines
        .filter((line) => line.startsWith("stop "))
        .map((line) =>
          line.replace(/^stop \d+ /, "").replace(/ended=\d+/, "ended=x"),
        ),
      lines.filter((line) => !line.startsWith("stop ")),
    ] as const;
  };
  const [[lines, calls], [without, none]] = await Promise.all([
    says("[Holding]::new()"),
    says("$null"),
  ]);
  assert.deepEqual(lines, [
    "stopped code= ended= end=decided",
    "ending code=5 ended= end=decided",
    "over code= ended= end=absent",
    "another code= ended= end=unknown",
    "ending code=5 ended= end=unknown",
    "refused code=5 ended= end=unknown",
    "over code= ended= end=complete",
    "over code= ended= end=absent",
    "ending code=5 ended=x end=complete",
    "stopped code= ended= end=unknown",
  ]);
  const held = [1, 2, 3, 4, 5, 7, 9, 10];
  assert.deepEqual(calls, [
    ...held.filter((id) => id !== 3 && id !== 4).map((id) => `asked ${id}`),
    ...held.map((id) => `freed ${id}`),
  ]);
  // Without what holds them, none is stopped, and nothing is said of its end.
  assert.deepEqual(none, []);
  const refused = without.filter((line) =>
    /^refused code=-\d+ ended= end=unknown$/.test(line),
  );
  assert.equal(refused.length, 8, without.join("\n"));
});

const START = "639000000000000000";
const LATER = "639000000900000000";
/** As Windows writes a time of this computer. */
const ticksOf = (ms: number) => `${BigInt(ms) * 10_000n + 621355968000000000n}`;

/** A program of an imitated Windows, and what comes of stopping it. */
interface Imitated {
  pid: number;
  parent?: number;
  startedAt?: string;
  type?: string;
  command?: string;
  stop?: string;
}

/**
 * A profile on the disk of this computer, and the programs of an imitated
 * Windows. Those that were stopped stay in its list, until the trial says that
 * they have gone.
 */
function onWindows(
  t: TestContext,
  given: Imitated[],
  {
    mains = [] as number[],
    held = new Map<number, number>(),
    patienceMs = 0,
    isCut = false,
    browser = "C:\\b.exe",
    /** What happens once a list was made, before it is read. */
    during = () => {},
    profile = newProfile(t),
  } = {},
) {
  const list = [...given];
  const asked: number[] = [];
  const told = { lists: 0, slow: 0 };
  const shows = ({ pid, parent = 20, startedAt = START, ...one }: Imitated) => {
    const place = one.type === CRASHES ? "database" : "user-data-dir";
    const command =
      one.command ??
      `${browser} --type=${one.type ?? "renderer"} "--${place}=${profile}${place === "database" ? "\\Crashpad" : ""}"`;
    return `${pid} ${parent} ${startedAt && `${startedAt}/1`} ${command.replace("PROFILE", profile)}`;
  };
  const run: Run = async (_, args) => {
    await sleep(50);
    const script = args.at(-1) ?? "";
    const [, pids = ""] = /foreach \(\$one in (.*)\) \{/.exec(script) ?? [];
    const stops = [...pids.matchAll(/'(\d+):(\d+)'/g)].map(([, pid]) => {
      asked.push(Number(pid));
      const one = list.find((each) => each.pid === Number(pid));
      return `stop ${pid} ${one?.stop ?? "stopped code= ended= end=decided"}`;
    });
    if (stops.length === 0) told.lists += 1;
    const lines = [...stops, "4 0  System", ...list.map(shows)];
    const code = isCut && stops.length > 0 ? null : 0;
    during();
    return { code, stdout: `${lines.join("\r\n")}\r\n`, stderr: "" };
  };
  const erase = async (limitMs = 4_000) => {
    const started = Date.now();
    const result = await eraseOnceUnused(profile, started + limitMs, {
      helpers: [`${browser} --type=`],
      mains: () => mains,
      held,
      slow: () => {
        told.slow += 1;
      },
      patienceMs,
      platform: "win32",
      run,
    });
    const ms = Date.now() - started;
    assert.ok(ms < limitMs + 1_500, `${ms} ms: no limit is longer`);
    assert.ok(!result.isErased || !existsSync(profile), "it tells the truth");
    return { ...result, ms };
  };
  return { profile, list, asked, told, run, erase };
}

function newProfile(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-ended-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const profile = join(folder, "browser-1-Ab12Cd");
  mkdirSync(join(profile, "Default"), { recursive: true });
  writeFileSync(join(profile, "Default", "Cookies"), "");
  return profile;
}

/** The main program of an imitated window. */
const MAIN: Imitated = {
  pid: 20,
  parent: 4,
  command: "C:\\b.exe --user-data-dir=PROFILE",
};

test("what is left of a program that has ended does not keep a profile", {
  concurrency: true,
}, async (t) => {
  // Those with a file still open, that only Windows refuses to erase.
  const held = new Set<string>();
  /** What happens as soon as one is erased. */
  const hooks = new Map<string, (profile: string) => void>();
  const real = promises.rm;
  t.mock.method(promises, "rm", async (...args: Parameters<typeof real>) => {
    const path = `${args[0]}`;
    if (held.has(path)) {
      throw Object.assign(new Error("held"), { code: "EBUSY" });
    }
    await real(...args);
    hooks.get(path)?.(path);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const usual = `C:\\b.exe --user-data-dir=D:\\me PROFILE`;
  const comesBack = (profile: string) => {
    mkdirSync(profile, { recursive: true });
  };

  await Promise.all([
    t.test("erased when it holds nothing, and stopped once", async (t) => {
      const it = onWindows(t, [{ pid: 21 }, { pid: 22, type: "utility" }]);
      const { isErased, erasing, stopped, rounds } = await it.erase();
      assert.ok(isErased);
      assert.deepEqual(it.asked, [21, 22], "not asked again");
      assert.deepEqual(stopped, ["renderer", "utility"]);
      assert.deepEqual(erasing, { tries: 1, code: "" });
      assert.equal(it.told.slow, 1);
      const stops = rounds.flatMap((round) => round.stops);
      assert.deepEqual(
        stops.map(({ type, end, threads }) => [type, end, threads]),
        [
          ["renderer", "decided", 1],
          ["utility", "decided", 1],
        ],
      );
      assert.equal(rounds.at(-1)?.asked, "list", "looked at once more");
    }),

    t.test("left, and said, when it holds a file", async (t) => {
      const it = onWindows(t, [{ pid: 21 }]);
      held.add(it.profile);
      const { isErased, erasing } = await it.erase();
      assert.ok(!isErased);
      assert.ok(existsSync(it.profile));
      assert.ok(erasing.tries > 5, `${erasing.tries}`);
      assert.equal(erasing.code, "EBUSY");
      assert.deepEqual(it.asked, [21]);
    }),

    t.test("erased as soon as it has let go of its files", async (t) => {
      const it = onWindows(t, [{ pid: 21 }]);
      held.add(it.profile);
      // Later than one series of tries.
      setTimeout(() => held.delete(it.profile), 3_500);
      const { isErased, erasing, ms } = await it.erase(8_000);
      assert.ok(isErased);
      assert.equal(erasing.code, "EBUSY");
      assert.ok(ms < 5_500, `${ms}`);
      assert.deepEqual(it.asked, [21]);
    }),

    t.test("left when its number is now that of another one", async (t) => {
      const it = onWindows(t, [{ pid: 21 }, { pid: 22 }]);
      held.add(it.profile);
      setTimeout(() => {
        it.list[0] = { pid: 21, parent: 4, startedAt: LATER, command: usual };
        held.delete(it.profile);
      }, 500);
      // The profile is freed at once, while that one uses it.
      hooks.set(it.profile, comesBack);
      const { isErased } = await it.erase(7_000);
      assert.ok(!isErased);
      assert.deepEqual(it.asked, [21, 22], "that one was not stopped");
    }),

    t.test("left when the usual browser has it", async (t) => {
      const it = onWindows(t, [
        { pid: 21, parent: 99 },
        { pid: 30, parent: 4, command: usual },
        { pid: 31, parent: 30 },
      ]);
      const { isErased, erasing, late } = await it.erase();
      assert.ok(!isErased);
      assert.deepEqual(erasing, { tries: 0, code: "" }, "not even tried");
      assert.deepEqual(it.asked, [21]);
      assert.deepEqual(late, [
        "renderer",
        "another (main)",
        "another (renderer)",
      ]);
    }),

    t.test("left when a program appears once it was erased", async (t) => {
      const it = onWindows(t, [{ pid: 21 }]);
      hooks.set(it.profile, () => {
        it.list.push({ pid: 40, parent: 4, command: usual });
      });
      const { isErased } = await it.erase();
      assert.ok(!isErased);
      assert.deepEqual(it.asked, [21]);
    }),

    t.test("erased again when it comes back", async (t) => {
      const it = onWindows(t, [{ pid: 21 }]);
      hooks.set(it.profile, (profile) => {
        hooks.delete(profile);
        // After it was seen to have gone.
        setTimeout(() => comesBack(profile), 50);
      });
      const { isErased, erasing } = await it.erase();
      assert.ok(isErased);
      assert.ok(!existsSync(it.profile));
      assert.equal(erasing.tries, 2);
    }),

    t.test("the one that saves crashes is waited for", async (t) => {
      const stays = onWindows(t, [{ pid: 21, type: CRASHES }]);
      const goes = onWindows(t, [{ pid: 21, type: CRASHES }]);
      const ends = onWindows(t, [
        {
          pid: 21,
          type: CRASHES,
          stop: "ending code=5 ended=9 end=complete",
        },
      ]);
      setTimeout(() => goes.list.pop(), 800);
      const [left, erased, ended] = await Promise.all([
        stays.erase(),
        goes.erase(),
        ends.erase(),
      ]);
      assert.ok(!left.isErased);
      assert.equal(left.erasing.tries, 0);
      assert.ok(erased.isErased);
      assert.ok(erased.ms >= 750, `${erased.ms}`);
      assert.ok(ended.isErased);
      for (const it of [stays, goes, ends]) assert.deepEqual(it.asked, [21]);
    }),

    t.test("the browser itself is told to end as well", async (t) => {
      const main = {
        pid: 20,
        parent: 4,
        command: "C:\\b.exe --user-data-dir=PROFILE",
      };
      const ours = onWindows(t, [main, { pid: 21 }], { mains: [20] });
      const { isErased, stopped } = await ours.erase();
      assert.ok(isErased);
      assert.deepEqual(ours.asked, [21, 20]);
      assert.deepEqual(stopped, ["renderer", "main"]);
      // The same one, when it is not the one that was started.
      const other = onWindows(t, [main, { pid: 21 }]);
      assert.ok(!(await other.erase()).isErased);
      assert.deepEqual(other.asked, []);
    }),

    t.test("left at the least doubt", async (t) => {
      const doubts: Imitated[] = [
        { pid: 21, startedAt: "" },
        { pid: 21, stop: "stopped code= ended= end=unknown" },
        { pid: 21, stop: "ending code=5 ended= end=unknown" },
        { pid: 21, stop: "refused code=5 ended= end=unknown" },
        { pid: 21, stop: "over code= ended= end=absent" },
        { pid: 21, stop: "stopped code= ended= end=dec" },
      ];
      await Promise.all([
        ...doubts.map(async (one) => {
          const it = onWindows(t, [one]);
          const { isErased, erasing } = await it.erase();
          assert.ok(!isErased, JSON.stringify(one));
          assert.equal(erasing.tries, 0, JSON.stringify(one));
        }),
        (async () => {
          const it = onWindows(t, [{ pid: 21 }], { isCut: true });
          assert.ok(!(await it.erase()).isErased, "the answer was cut");
          assert.ok(it.asked.length > 1, "asked again");
        })(),
      ]);
    }),
  ]);
});

test("a browser that has ended is known by its number and its start", {
  concurrency: true,
}, async (t) => {
  const usual = "C:\\b.exe --user-data-dir=D:\\me PROFILE";
  // The first list is already late.
  const patienceMs = -1;

  await Promise.all([
    t.test("it ends while the system answers", async (t) => {
      const mains = [20];
      const during = () => {
        if (mains.pop()) it.list.shift();
      };
      const given = [MAIN, { pid: 21 }, { pid: 22, parent: 21 }];
      const it = onWindows(t, given, { mains, during, patienceMs });
      const { isErased, late, stopped } = await it.erase();
      assert.ok(isErased);
      assert.deepEqual(it.asked, [21, 22, 20]);
      assert.deepEqual(late, ["main", "renderer"]);
      assert.deepEqual(stopped, ["renderer", "main"]);
    }),

    t.test("the system goes on showing it", async (t) => {
      const mains = [20];
      const during = () => mains.pop();
      const given = [MAIN, { pid: 21 }];
      // It ends in the first list, long before anything is stopped.
      const early = onWindows(t, given, { mains, during, patienceMs: 500 });
      // It had ended before the first list.
      const held = new Map([[20, Date.now()]]);
      const before = onWindows(t, given, { held, patienceMs: 500 });
      for (const it of [early, before]) {
        const { isErased } = await it.erase();
        assert.ok(isErased);
        assert.ok(it.told.lists > 3, "shown several times");
        assert.deepEqual(it.asked, [21, 20]);
      }
    }),

    t.test("held for a few lists, then still shown", async (t) => {
      const mains = [20];
      const during = () => {
        // Later than the usual time: its end was slow to be told.
        if (it.told.lists === 4) mains.pop();
      };
      const given = [MAIN, { pid: 21 }, { pid: 22, type: "utility" }];
      const it = onWindows(t, given, { mains, during, patienceMs: 400 });
      const { isErased, late, stopped } = await it.erase();
      assert.ok(isErased);
      assert.deepEqual(it.asked.sort(), [20, 21, 22]);
      assert.deepEqual(late, ["main", "renderer", "utility"]);
      assert.equal(stopped.length, 3);
    }),

    t.test("left when nothing tells that it is the same", async (t) => {
      const now = Date.now();
      const doubts: [string, Map<number, number>][] = [
        [START, new Map()],
        [START, new Map([[20, 0]])],
        [START, new Map([[23, now]])],
        ["", new Map([[20, now]])],
        ["0", new Map([[20, now]])],
        [ticksOf(now - 500), new Map([[20, now]])],
        [ticksOf(now + 500), new Map([[20, now]])],
      ];
      await Promise.all(
        doubts.map(async ([startedAt, held]) => {
          const child = { pid: 21, startedAt: ticksOf(now + 1_000) };
          const given = [{ ...MAIN, startedAt }, child];
          const it = onWindows(t, given, { held, patienceMs });
          const { isErased, erasing, late } = await it.erase();
          assert.ok(!isErased, startedAt);
          assert.equal(erasing.tries, 0, startedAt);
          assert.deepEqual(it.asked, [], startedAt);
          assert.deepEqual(
            late,
            ["another (main)", "another (renderer)"],
            startedAt,
          );
        }),
      );
    }),

    t.test("another one that has its number is not stopped", async (t) => {
      const mains = [20];
      const during = () => {
        if (!mains.pop()) return;
        // The usual browser of the user, given this profile as a text, and one
        // of its own programs. It comes after the end of the other.
        const startedAt = ticksOf(Date.now() + 20);
        const command = usual;
        it.list[0] = { pid: 20, parent: 4, startedAt, command };
        it.list.push({ pid: 31, startedAt: ticksOf(Date.now() + 40) });
      };
      const given = [MAIN, { pid: 21 }];
      const it = onWindows(t, given, { mains, during, patienceMs: 500 });
      const { isErased, erasing, late } = await it.erase();
      assert.ok(!isErased);
      assert.equal(erasing.tries, 0);
      // What the one that ended left behind is still its own.
      assert.deepEqual(it.asked, [21]);
      assert.deepEqual(late, [
        "another (main)",
        "renderer",
        "another (renderer)",
      ]);
    }),
  ]);
});

test("the end of the browser itself is noted for its closing", async (t) => {
  const { spawn: real } = childProcess;
  const platform = Object.getOwnPropertyDescriptor(process, "platform") ?? {};
  const { MOODLE_AGENT_BROWSER: chosen } = process.env;
  const use = (start: unknown) => {
    Object.assign(childProcess, { spawn: start });
    syncBuiltinESMExports();
  };
  const folder = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-noted-"));
  const another = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-noted-"));
  t.after(() => {
    use(real);
    Object.defineProperty(process, "platform", platform);
    if (chosen === undefined) delete process.env.MOODLE_AGENT_BROWSER;
    else process.env.MOODLE_AGENT_BROWSER = chosen;
    for (const one of [folder, another]) {
      rmSync(one, { recursive: true, force: true });
    }
  });
  // A Windows where nothing is started for real. It is never run.
  const browser = process.execPath;
  process.env.MOODLE_AGENT_BROWSER = browser;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });

  /** Only what a window and its closing ask of a program. */
  const imitated = (pid: number) => {
    const streams = Array.from({ length: 5 }, () => new PassThrough());
    const [stdin, stdout, stderr, input, output] = streams as [
      PassThrough,
      PassThrough,
      PassThrough,
      PassThrough,
      PassThrough,
    ];
    const child = Object.assign(new EventEmitter(), {
      pid,
      exitCode: null as number | null,
      signalCode: null,
      stdio: streams,
      ...{ stdin, stdout, stderr },
    });
    return { child, input, output };
  };
  const browsers: ReturnType<typeof imitated>["child"][] = [];
  const startBrowser = () => {
    const { child, input, output } = imitated(browsers.length === 0 ? 20 : 30);
    browsers.push(child);
    const tell = (message: object) =>
      output.write(`${JSON.stringify(message)}\0`);
    input.setEncoding("utf8").on("data", (text: string) => {
      for (const message of text.split("\0").filter(Boolean)) {
        const { id, method } = JSON.parse(message);
        if (method === "Browser.close") {
          child.exitCode = 0;
          child.emit("exit", 0, null);
          return;
        }
        tell({ id, result: { sessionId: "1" } });
        if (method !== "Target.setDiscoverTargets") continue;
        const targetInfo = { targetId: "1", type: "page", url: "about:blank" };
        tell({ method: "Target.targetCreated", params: { targetInfo } });
      }
    });
    return child;
  };
  let system: ReturnType<typeof onWindows> | undefined;
  const startPowershell = (command: string, args: string[]) => {
    const { child } = imitated(50);
    system?.run(command, args).then((answer) => {
      child.stdout.end(answer?.stdout);
      child.stderr.end();
      child.stdout.on("end", () => child.emit("close", answer?.code));
    });
    return child;
  };
  use((command: string, args: string[]) =>
    command === browser ? startBrowser() : startPowershell(command, args),
  );

  const left: string[] = [];
  const open = async (folder: string) => {
    const window = await WindowsBrowser.open(
      folder,
      new URL("https://x.test"),
      {
        slow: () => {},
        left: (profile) => left.push(profile),
        older: (profile) => left.push(profile),
      },
    );
    const [name = ""] = readdirSync(folder);
    return { window, profile: join(folder, name) };
  };
  const { window, profile } = await open(folder);
  const early = await open(another);
  // This one ends long before it is closed. The usual browser of the user, given
  // its profile as a text, then takes its number.
  const [, ended] = browsers;
  if (ended) ended.exitCode = 0;
  ended?.emit("exit", 0, null);
  const usual = {
    pid: 30,
    parent: 4,
    startedAt: ticksOf(Date.now() + 100),
    command: `"${browser}" --user-data-dir=D:\\me "${early.profile}"`,
  };
  // More than the second that does not tell which one started first.
  await sleep(1_300);
  const command = `"${browser}" "--user-data-dir=PROFILE"`;
  const startedAt = ticksOf(Date.now() - 2_000);
  // Windows shows it all along, though it ends as soon as it is asked to.
  system = onWindows(
    t,
    [
      { pid: 20, parent: 4, startedAt, command },
      { pid: 21, startedAt: ticksOf(Date.now()) },
      usual,
    ],
    { browser: `"${browser}"`, profile },
  );
  await Promise.all([window.close(), early.window.close()]);
  assert.ok(!system.asked.includes(usual.pid), "another one has its number");
  assert.deepEqual(system.asked, [21, 20]);
  assert.deepEqual(left, [early.profile]);
  assert.ok(existsSync(early.profile));
  assert.ok(!existsSync(profile));
});

test("a program is the same with its number and its start", () => {
  const program = { pid: 21, parent: 1, startedAt: START, command: "" };
  const other = { ...program, command: "x", threads: 1 };
  assert.ok(isIn([{ ...program, pid: 3 }, program], other));
  assert.ok(!isIn([program], { ...program, startedAt: LATER }));
  assert.ok(!isIn([program], { ...program, pid: 22 }));
  for (const startedAt of ["", "0"]) {
    const unknown = { ...program, startedAt };
    assert.ok(!isIn([unknown], unknown), "nothing tells that it is the same");
  }
  // Nor is one older than a time that its start does not precede for sure.
  const now = Date.now();
  const older = (startedAt: string) => isOlder({ ...program, startedAt }, now);
  assert.ok(older(ticksOf(now - 1_001)));
  for (const ms of [1_000, 0, -1_000]) assert.ok(!older(ticksOf(now - ms)));
  for (const startedAt of ["", "0"]) assert.ok(!older(startedAt));
  // The list can show it with another letter, never with another start.
  const name = "browser-1-Ab";
  const line = `21 1 ${START}/0 C:\\b.exe ${name}`;
  assert.ok(isInUse(name, line));
  assert.ok(!isInUse(name, line, [program]));
  assert.ok(isInUse(name, `${line}\r\n22 1 ${START}/3 ${name}`, [program]));
  assert.ok(isInUse(name, `a line that was cut ${name}`, [program]));
  assert.ok(isInUse(name, null, [program]));
});

test("a system that does not answer is not waited for each time", async () => {
  const programs = Array.from({ length: 50 }, (_, index) => ({
    // No system gives such a number to a program.
    pid: 99_999_900 + index,
    parent: 1,
    startedAt: "",
    command: "it --a",
  }));
  const given: number[] = [];
  const silent = async (...args: Parameters<Run>) => {
    const timeoutMs = args[3] ?? Number.NaN;
    given.push(timeoutMs);
    await sleep(Math.min(timeoutMs, 200));
    return null;
  };
  const started = performance.now();
  await stopPrograms(programs, "darwin", silent, 1_000);
  assert.ok(performance.now() - started < 3_000, "one time for all of them");
  assert.ok(given.length < programs.length);
  assert.ok(given.every((ms) => ms > 0 && ms <= 1_000));
  assert.ok((given.at(-1) ?? 0) < 1_000, "only what is left of it");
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
