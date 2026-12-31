import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { findBrowser, isSnap } from "../src/browser.ts";
import { checkSession } from "../src/session.ts";
import { signIn } from "../src/sign-in.ts";
import { MoodleSite } from "../src/site.ts";
import { cli, type Home } from "./agent.ts";
import {
  browserGone,
  browserOf,
  closingsOf,
  dataOf,
  KEY_PLACE,
  note,
  onDesktop,
  PASSWORD,
  profileFolders,
  profiles,
  terminal,
  trial,
} from "./desktop.ts";
import type { FakeMoodle } from "./fake-moodle/server.ts";
import { leaked } from "./leaks.ts";
import {
  active,
  endAll,
  freeze,
  isListening,
  onRealSystem,
  running,
  secondsSince,
  until,
} from "./system.ts";

const isLinux = process.platform === "linux";

function assertNothingLeaked(moodle: FakeMoodle, home: Home, said: string) {
  const secrets = [...moodle.secrets, PASSWORD];
  assert.deepEqual(leaked(secrets, said), []);
  for (const path of home.files()) {
    assert.deepEqual(leaked(secrets, readFileSync(path)), [], path);
  }
}

/** The sign-on service has given others to the same address. */
function assertOnlySessionSent(moodle: FakeMoodle) {
  const sent = (byConnector: boolean) =>
    moodle.requests
      .filter(({ connector }) => connector === byConnector)
      .flatMap(({ cookies }) => cookies);
  assert.ok(sent(false).includes("JSESSIONID"), "the browser has it");
  assert.deepEqual([...new Set(sent(true))], ["MoodleSession"]);
}

/**
 * Starts to sign in, until the browser shows the form or, once it is filled,
 * until the connector waits for the answer of Moodle.
 */
async function startSignIn(moodle: FakeMoodle, home: Home) {
  moodle.addFault({
    path: "/moodle/my/",
    connectorOnly: true,
    delayMs: 60_000,
  });
  const child = spawn(
    process.execPath,
    [cli, "signin", moodle.url, ...KEY_PLACE],
    { env: home.env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let said = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (text) => {
      said += text;
    });
  }
  const closed = once(child, "close");
  await until(
    () =>
      child.exitCode !== null ||
      moodle.requests.some(({ connector, path }) =>
        moodle.signInByItself ? connector : path === "/cas/login",
      ),
    "the sign-in",
  );
  assert.equal(child.exitCode, null, said);
  note(home, "window ready");
  return {
    child,
    stop: async (signal?: NodeJS.Signals) => {
      if (signal) {
        child.kill(signal);
        note(home, `command sent ${signal}`);
      }
      const [code] = await closed;
      note(home, "command over");
      moodle.clearFaults();
      return { code, said };
    },
  };
}

/** Without the command, to choose how long to wait. */
const directly = (
  moodle: FakeMoodle,
  home: Home,
  timeoutMs = 60_000,
  cancelled = new AbortController().signal,
  left: (profile: string) => void = (profile) => assert.fail(profile),
) =>
  signIn(
    new MoodleSite(moodle.url),
    dataOf(home),
    cancelled,
    {
      opened: () => {},
      slow: () => {},
      left,
      older: (profile) => assert.fail(profile),
    },
    timeoutMs,
  );

/** Long enough to take what it must not, or to ask once more. */
const GRACE_MS = 2_500;

/** Must still be waiting for the user, a while after Moodle has seen this. */
async function assertKeepsWaiting(
  moodle: FakeMoodle,
  home: Home,
  seen: (request: FakeMoodle["requests"][number]) => boolean,
) {
  const controller = new AbortController();
  let isOver = false;
  const signingIn = directly(moodle, home, undefined, controller.signal);
  const ended = signingIn
    .catch(() => {})
    .then(() => {
      isOver = true;
    });
  await until(() => isOver || moodle.requests.some(seen), "the browser");
  await Promise.race([ended, sleep(GRACE_MS)]);
  controller.abort();
  await assert.rejects(signingIn, { code: "cancelled" });
}

/** A window that shows the form, and whose other programs are all stuck. */
async function startFrozen(
  moodle: FakeMoodle,
  home: Home,
  left?: (profile: string) => void,
) {
  moodle.signInByItself = false;
  const controller = new AbortController();
  const { signal } = controller;
  const signingIn = directly(moodle, home, undefined, signal, left);
  signingIn.catch(() => {});
  await until(
    () => moodle.requests.some(({ path }) => path === "/cas/login"),
    "the form",
  );
  const others = (await browserOf(home)).filter(({ arguments: given }) =>
    /--(type|database)=/.test(given),
  );
  assert.ok(others.length > 1);
  await freeze(others);
  const [profile = ""] = profileFolders(home);
  return {
    profile,
    cancel: () => {
      controller.abort();
      return signingIn;
    },
  };
}

async function assertCalendarWorks(moodle: FakeMoodle, home: Home) {
  await home.run(["calendar", ...KEY_PLACE], moodle.calendarUrl);
  assert.match(await home.ask("upcoming_deadlines"), /carte du ciel/);
}

test("signing in with a browser", {
  ...onRealSystem,
  // The trials of the other files run meanwhile: a small Mac has gone too slow.
  concurrency: process.platform === "darwin" ? 2 : 3,
}, async (t) => {
  await Promise.all([
    t.test("keeps the session, and only the session", (t) =>
      onDesktop(t, async (moodle, home) => {
        const said = await home.run(["signin", moodle.url, ...KEY_PLACE]);
        assert.match(said, /Your password|A browser window opens/);
        assert.match(said, /Signed in\. The session is saved, encrypted/);
        assert.deepEqual(profiles(home), []);
        assertNothingLeaked(moodle, home, said);

        const sent = (connector: boolean) =>
          moodle.requests
            .filter((request) => request.connector === connector)
            .map(({ method, path }) => `${method} ${path}`);
        assert.deepEqual(sent(true), ["GET /moodle/my/"]);
        assertOnlySessionSent(moodle);
        assert.deepEqual(
          sent(false).filter((request) => !request.startsWith("GET ")),
          ["POST /cas/login"],
        );
        // Every browser asks for the icon of the site.
        const refused = moodle.requests.filter((request) => request.refused);
        assert.ok(refused.every(({ path }) => path === "/favicon.ico"));

        // Only the password can open the session again once it is over.
        moodle.expireSignOn();
        assert.match(
          await home.ask("connection_status"),
          /Moodle session .*: expired or refused\./,
        );
        assert.match(await home.run(["signin", ...KEY_PLACE]), /Signed in/);
      }),
    ),

    t.test("can be stopped by force without leaving a secret", (t) =>
      onDesktop(t, async (moodle, home) => {
        const { stop } = await startSignIn(moodle, home);
        assert.notDeepEqual(profiles(home), []);
        const { said } = await stop("SIGKILL");
        await browserGone(home);
        assert.notDeepEqual(profiles(home), []);
        assertNothingLeaked(moodle, home, said);
        await assertCalendarWorks(moodle, home);
        await home.run(["signout"]);
        assert.deepEqual(profiles(home), []);
      }),
    ),

    t.test("signing out tells the truth while a browser goes away", (t) =>
      onDesktop(t, async (moodle, home) => {
        const { stop } = await startSignIn(moodle, home);
        const [profile] = profileFolders(home);
        assert.ok(profile);
        const signOut = async () => {
          const { code, output } = await home.try(["signout"]);
          const [left] = profileFolders(home);
          assert.equal(code, left ? 1 : 0, output);
          assert.equal(output.includes(profile), left !== undefined, output);
          return code === 0;
        };
        assert.equal(await signOut(), false, "the window is open");
        await stop("SIGKILL");
        await until(signOut, "the end of the profile");
        await browserGone(home);
        assert.deepEqual(profileFolders(home), [], "nothing came back");
      }),
    ),

    t.test(
      "can be cancelled",
      { skip: process.platform === "win32" && "Windows has no such signal" },
      (t) =>
        onDesktop(t, async (moodle, home) => {
          const { stop } = await startSignIn(moodle, home);
          const asked = Date.now();
          const { code, said } = await stop("SIGINT");
          assert.ok(Date.now() - asked < 15_000, "does not wait for Moodle");
          assert.equal(code, 1);
          assert.match(said, /Cancelled\. Nothing was saved/);
          assert.deepEqual(profiles(home), []);
          assertNothingLeaked(moodle, home, said);
          assert.equal(home.file("vault.key"), "");
          await assertCalendarWorks(moodle, home);
        }),
    ),

    t.test(
      "opens no way in for other programs, and shows them no secret",
      { skip: !isLinux && "looks at the programs as only Linux allows" },
      (t) =>
        onDesktop(t, async (moodle, home) => {
          const { child, stop } = await startSignIn(moodle, home);
          const browser = await browserOf(home);
          assert.ok(browser.length > 1);
          assert.deepEqual(
            browser.filter(({ pid }) => isListening(pid)),
            [],
          );
          assert.ok(isListening(process.pid), "the fake Moodle does");
          const secrets = [...moodle.secrets, PASSWORD];
          for (const { arguments: given } of [
            ...browser,
            ...(await running(cli)).filter(({ pid }) => pid === child.pid),
          ]) {
            assert.deepEqual(leaked(secrets, given), []);
          }
          assert.ok(!profiles(home).some((path) => /DevTools/.test(path)));
          await stop("SIGTERM");
          await browserGone(home);
        }),
    ),

    t.test(
      "says when the window went away, and keeps no report of a crash",
      { skip: !isLinux && "finds the browser as only Linux allows" },
      (t) =>
        onDesktop(t, async (moodle, home) => {
          moodle.signInByItself = false;
          // Closed before the page has come: not a browser that fails.
          moodle.addFault({ path: "/cas/login", delayMs: 60_000 });
          const { stop } = await startSignIn(moodle, home);
          const [browser] = (await browserOf(home)).filter(
            ({ arguments: given }) =>
              given.includes("--user-data-dir=") && !given.includes("--type="),
          );
          process.kill(browser?.pid ?? Number.NaN, "SIGABRT");
          const { code, said } = await stop();
          assert.equal(code, 1);
          assert.match(said, /window was closed/);
          assert.deepEqual(profiles(home), []);
          // The program that saves the crash ends a little after the browser.
          await browserGone(home);
          assert.deepEqual(profileFolders(home), [], "nothing came back");
          assert.ok(!home.files().some((path) => path.endsWith(".dmp")));
          assertNothingLeaked(moodle, home, said);
        }),
    ),

    t.test("goes away even with programs that are stuck", (t) =>
      onDesktop(t, async (moodle, home) => {
        const { cancel } = await startFrozen(moodle, home);
        await assert.rejects(cancel(), { code: "cancelled" });
        assert.deepEqual(profileFolders(home), []);
        assert.deepEqual(await browserOf(home), [], "none is left");
        const [closing] = closingsOf(home);
        assert.ok(closing?.isErased);
        // Windows may end some of them, stuck or not, with their browser.
        if (process.platform !== "win32") assert.ok(closing.stopped.length > 0);
      }),
    ),

    t.test("leaves the usual browser alone, whatever it is given", (t) =>
      onDesktop(t, async (moodle, home) => {
        const usual: ChildProcess[] = [];
        const isRunning = ({ exitCode, signalCode }: ChildProcess) =>
          exitCode === null && signalCode === null;
        const left: string[] = [];
        const { cancel, profile } = await startFrozen(moodle, home, (path) =>
          left.push(path),
        );
        try {
          for (const [name, page] of [
            ["path", `./${basename(profile)}`],
            ["text", `about:blank? --type=x --user-data-dir=${profile} y`],
            // It gives this one to its other programs, as a text or an option.
            ["option", `--user-agent=x --user-data-dir=${profile} y`],
          ] as const) {
            const folder = join(home.folder, `usual ${name}`);
            const flags = [
              "--no-first-run",
              "--no-default-browser-check",
              "--password-store=basic",
              "--use-mock-keychain",
              "--disable-background-networking",
              "--disable-component-update",
              "--disable-sync",
              `--user-data-dir=${folder}`,
            ];
            usual.push(
              spawn(findBrowser(), [page, ...flags], {
                cwd: dirname(profile),
                env: home.env,
                stdio: "ignore",
              }),
            );
            // It has its other programs too.
            await until(
              async () =>
                (await running(folder)).some(({ arguments: given }) =>
                  given.includes("--type=renderer"),
                ),
              "the usual browser",
            );
          }
          await assert.rejects(cancel(), { code: "cancelled" });
          assert.deepEqual(left, [profile], "named, not erased");
          assert.ok(usual.every(isRunning), "still open");
          const [closing] = closingsOf(home);
          assert.ok(closing && !closing.isErased);
          assert.ok(closing.late.includes("another (main)"));
          const everyone = await running("");
          const parents = new Map(
            everyone.map(({ pid, parent }) => [pid, parent]),
          );
          // At most one browser, its other programs, and theirs.
          const isOfUsual = (pid = 0, steps = 5): boolean =>
            steps > 0 &&
            (usual.some((browser) => browser.pid === pid) ||
              isOfUsual(parents.get(pid), steps - 1));
          const naming = everyone.filter(({ arguments: given }) =>
            given.includes(basename(profile)),
          );
          assert.ok(
            naming.some(({ pid }) => parents.get(pid) === usual[2]?.pid),
          );
          const others = naming.filter(({ pid }) => !isOfUsual(pid));
          const still = await active(others);
          assert.deepEqual(still, [], "those of the window are stopped");
          if (process.platform !== "win32") {
            assert.ok(closing.stopped.length > 0);
          }
        } finally {
          for (const browser of usual) browser.kill("SIGKILL");
        }
        await endAll(basename(home.folder));
        // Signing out would rightly refuse it, as long as this test runs.
        assert.deepEqual(profileFolders(home), left);
        rmSync(profile, { recursive: true, maxRetries: 5 });
      }),
    ),

    t.test("takes neither a wrong password nor a visitor for a sign-in", (t) =>
      onDesktop(t, async (moodle, home) => {
        const site = new MoodleSite(moodle.url);
        const checks = () =>
          moodle.requests.filter(({ connector }) => connector).length;
        moodle.signInByItself = "wrong password";
        await assertKeepsWaiting(
          moodle,
          home,
          ({ method, path }) => method === "POST" && path === "/cas/login",
        );
        assert.equal(checks(), 0);
        await assert.rejects(directly(moodle, home, 500), {
          code: "signInTimeout",
        });

        moodle.openToVisitors = true;
        moodle.addFault({
          path: "/moodle/login/index.php",
          status: 303,
          headers: {
            location: `${moodle.url}/my/`,
            "set-cookie": "MoodleSession=visitor; Path=/moodle/",
          },
        });
        await assertKeepsWaiting(moodle, home, ({ connector }) => connector);
        assert.equal(checks(), 1, "one question, not one after the other");
        assert.deepEqual(home.files(), []);

        // Moodle can change the session as soon as it is checked.
        moodle.clearFaults();
        moodle.openToVisitors = false;
        moodle.signInByItself = true;
        moodle.renewSessions = true;
        const cookies = await directly(moodle, home);
        const { problem } = await checkSession(site, cookies);
        assert.equal(problem, null, "the last cookie is the one kept");
      }),
    ),

    t.test("keeps the one session that Moodle accepts", (t) =>
      onDesktop(t, async (moodle, home) => {
        // Tried before or after the other: the browser gives them in no order.
        moodle.signOnCookies.push({
          name: "MoodleSessionOther",
          path: "/moodle/my/",
        });
        const cookies = await directly(moodle, home);
        assert.deepEqual(
          cookies.map(({ name }) => name),
          ["MoodleSession"],
        );
        const checks = moodle.requests.filter(({ connector }) => connector);
        assert.ok(
          checks.every((check) => check.cookies.length === 1),
          "one at a time",
        );
        assert.deepEqual(checks.at(-1)?.cookies, ["MoodleSession"]);
        const site = new MoodleSite(moodle.url);
        assert.equal((await checkSession(site, cookies)).problem, null);
      }),
    ),

    t.test("says when the site wants another cookie", (t) =>
      onDesktop(t, async (moodle, home) => {
        // As a site behind several servers does, without the cookie of one.
        moodle.addFault({
          path: "/moodle/my/",
          connectorOnly: true,
          status: 303,
          headers: { location: `${moodle.url}/login/index.php` },
        });
        const started = Date.now();
        await assert.rejects(directly(moodle, home), {
          code: "cookieNotEnough",
        });
        assert.ok(Date.now() - started < 20_000, "not after ten minutes");
        assertOnlySessionSent(moodle);
        assert.deepEqual(home.files(), []);
      }),
    ),
  ]);
});

test("without a browser that works, says it and changes nothing", (t) =>
  trial(t, async (moodle, home) => {
    home.env = terminal(home);
    const times: string[] = [];
    const refused = async (env: NodeJS.ProcessEnv) => {
      const asked = Date.now();
      const said = await home.fail(["signin", moodle.url], "", env);
      times.push(secondsSince(asked));
      return said;
    };
    await home.run(["calendar", "--key-file"], moodle.calendarUrl);
    const vault = readFileSync(home.file("vault.db"));
    // It starts, then refuses what a browser would accept.
    const failing = {
      MOODLE_AGENT_BROWSER: process.execPath,
      ...(isLinux && { DISPLAY: ":987" }),
    };
    const trials: [NodeJS.ProcessEnv, RegExp][] = [
      [{ MOODLE_AGENT_BROWSER: join(home.folder, "none") }, /No browser/],
      [failing, /did not start.*\(Target\.\w+, \d+ s, exit \d+\)/],
    ];
    if (isLinux) {
      trials.push([{ MOODLE_AGENT_BROWSER: process.execPath }, /no screen/]);
    }
    for (const [env, expected] of trials) {
      const said = await refused(env);
      assert.match(said, expected);
      assert.match(said, /The calendar works without signing in/);
      assert.deepEqual(profiles(home), []);
    }
    // What a sign-in stopped by force left goes away with the next one.
    const folder = dirname(home.file("vault.db"));
    const left = (pid: number) =>
      join(folder, `browser-${pid}-${randomUUID()}`);
    const ours = left(process.pid);
    const ended = left(99_999_999);
    for (const profile of [ended, ours]) {
      mkdirSync(profile);
      writeFileSync(join(profile, "file"), "");
    }
    const said = await refused(failing);
    assert.match(said, /An earlier sign-in.* could not be erased/);
    assert.ok(said.includes(ours), "names the one that stays");
    assert.ok(!said.includes(ended), "and no other");
    assert.deepEqual(
      profiles(home),
      [join(ours, "file")],
      "the one of a program that still runs is left alone",
    );
    // Signing out would rightly refuse it too, as long as this test runs.
    rmSync(ours, { recursive: true });
    assert.deepEqual(readFileSync(home.file("vault.db")), vault);
    assert.match(await home.ask("upcoming_deadlines"), /carte du ciel/);
    t.diagnostic(`signing in: ${times.join(", ")}`);
  }));

test("a browser from Snap cannot be used: it does not see our folder", () => {
  for (const path of ["/snap/chromium/1/chrome", "/usr/bin/snap"]) {
    assert.equal(isSnap(path), true, path);
  }
  for (const path of ["/opt/google/chrome/chrome", "/home/me/snap/chrome"]) {
    assert.equal(isSnap(path), false, path);
  }
});
