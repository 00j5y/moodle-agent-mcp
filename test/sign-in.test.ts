import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { isSnap } from "../src/browser.ts";
import { checkSession } from "../src/session.ts";
import { signIn } from "../src/sign-in.ts";
import { MoodleSite } from "../src/site.ts";
import { cli, Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { leaked } from "./leaks.ts";
import { isListening, onRealSystem, running } from "./system.ts";

const PASSWORD = "correct horse battery staple é&+";
const isLinux = process.platform === "linux";

/** A Moodle and a computer of their own, so that tests can run together. */
async function trial(run: (moodle: FakeMoodle, home: Home) => Promise<void>) {
  const moodle = await startFakeMoodle();
  moodle.credentials.password = PASSWORD;
  moodle.signInByItself = true;
  const home = new Home();
  try {
    await run(moodle, home);
  } finally {
    await moodle.close();
    home.remove();
  }
}

/**
 * A browser needs more from its system than our own commands. On Linux, its
 * temporary files are searched too: elsewhere, the path would be too long.
 */
const desktop = (home: Home) => ({
  ...process.env,
  ...home.env,
  ...(isLinux && { TMPDIR: home.folder }),
});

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

const profiles = (home: Home) =>
  home.files().filter((path) => /[\\/]browser-\d+-/.test(path));

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let tries = 0; !condition(); tries += 1) {
    assert.ok(tries < 300, `still waiting: ${what}`);
    await sleep(100);
  }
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
    [cli, "signin", moodle.url, "--key-file"],
    { env: desktop(home), stdio: ["ignore", "pipe", "pipe"] },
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
  return {
    child,
    stop: async (signal?: NodeJS.Signals) => {
      if (signal) child.kill(signal);
      const [code] = await closed;
      moodle.clearFaults();
      return { code, said };
    },
  };
}

/** Without the command, to choose how long to wait. */
const directly = (moodle: FakeMoodle, home: Home, timeoutMs = 60_000) =>
  signIn(
    new MoodleSite(moodle.url),
    join(home.folder, "data"),
    new AbortController().signal,
    () => {},
    timeoutMs,
  );

async function assertCalendarWorks(moodle: FakeMoodle, home: Home) {
  await home.run(["calendar", "--key-file"], moodle.calendarUrl);
  assert.match(await home.ask("upcoming_deadlines"), /carte du ciel/);
}

test("signing in with a browser", {
  ...onRealSystem,
  concurrency: 3,
}, async (t) => {
  await Promise.all([
    t.test("keeps the session, and only the session", () =>
      trial(async (moodle, home) => {
        const env = desktop(home);
        const said = await home.run(
          ["signin", moodle.url, "--key-file"],
          "",
          env,
        );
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
          /Moodle session .*: active\./,
        );
        assert.match(
          await home.run(["signin", "--key-file"], "", env),
          /Signed in/,
        );
      }),
    ),

    t.test("can be stopped by force without leaving a secret", () =>
      trial(async (moodle, home) => {
        const { stop } = await startSignIn(moodle, home);
        assert.notDeepEqual(profiles(home), []);
        const { said } = await stop("SIGKILL");
        if (isLinux) {
          // The browser goes away when the pipe closes.
          await until(() => running(home.folder).length === 0, "the browser");
        }
        assert.notDeepEqual(profiles(home), []);
        assertNothingLeaked(moodle, home, said);
        await assertCalendarWorks(moodle, home);
        // Windows does not erase what a browser that still runs has opened.
        for (let tries = 1; profiles(home).length > 0; tries += 1) {
          await home.try(["signout"]);
          assert.ok(tries < 20, "the profile is still there");
        }
      }),
    ),

    t.test(
      "can be cancelled",
      { skip: process.platform === "win32" && "Windows has no such signal" },
      () =>
        trial(async (moodle, home) => {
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
      () =>
        trial(async (moodle, home) => {
          const { child, stop } = await startSignIn(moodle, home);
          const browser = running(home.folder);
          assert.ok(browser.length > 1);
          assert.deepEqual(
            browser.filter(({ pid }) => isListening(pid)),
            [],
          );
          assert.ok(isListening(process.pid), "the fake Moodle does");
          const secrets = [...moodle.secrets, PASSWORD];
          for (const { arguments: given } of [
            ...browser,
            ...running(cli).filter(({ pid }) => pid === child.pid),
          ]) {
            assert.deepEqual(leaked(secrets, given), []);
          }
          assert.ok(!profiles(home).some((path) => /DevTools/.test(path)));
          await stop("SIGTERM");
          await until(() => running(home.folder).length === 0, "the browser");
        }),
    ),

    t.test(
      "says when the window went away, and keeps no report of a crash",
      { skip: !isLinux && "finds the browser as only Linux allows" },
      () =>
        trial(async (moodle, home) => {
          moodle.signInByItself = false;
          // Closed before the page has come: not a browser that fails.
          moodle.addFault({ path: "/cas/login", delayMs: 60_000 });
          const { stop } = await startSignIn(moodle, home);
          const [browser] = running(home.folder).filter(
            ({ arguments: given }) =>
              given.includes("--user-data-dir=") && !given.includes("--type="),
          );
          process.kill(browser?.pid ?? Number.NaN, "SIGABRT");
          const { code, said } = await stop();
          assert.equal(code, 1);
          assert.match(said, /window was closed/);
          assert.deepEqual(profiles(home), []);
          assert.ok(!home.files().some((path) => path.endsWith(".dmp")));
          assertNothingLeaked(moodle, home, said);
          assert.deepEqual(running(home.folder), []);
        }),
    ),

    t.test("takes neither a wrong password nor a visitor for a sign-in", () =>
      trial(async (moodle, home) => {
        const site = new MoodleSite(moodle.url);
        const { username } = moodle.credentials;
        const wait = (timeoutMs = 4_000) => directly(moodle, home, timeoutMs);
        const checks = () =>
          moodle.requests.filter(({ connector }) => connector).length;
        moodle.credentials.username = "somebody else";
        moodle.addFault({
          path: "/cas/login",
          status: 401,
          body: "Wrong password",
        });
        await assert.rejects(wait(), { code: "signInTimeout" });
        assert.equal(checks(), 0);

        moodle.clearFaults();
        moodle.openToVisitors = true;
        moodle.addFault({
          path: "/moodle/login/index.php",
          status: 303,
          headers: {
            location: `${moodle.url}/my/`,
            "set-cookie": "MoodleSession=visitor; Path=/moodle/",
          },
        });
        await assert.rejects(wait(), { code: "signInTimeout" });
        assert.equal(checks(), 1, "one question, not one after the other");
        assert.deepEqual(home.files(), []);

        // Moodle can change the session as soon as it is checked.
        moodle.clearFaults();
        moodle.openToVisitors = false;
        moodle.credentials.username = username;
        moodle.renewSessions = true;
        const cookies = await wait(60_000);
        const { problem } = await checkSession(site, cookies);
        assert.equal(problem, null, "the last cookie is the one kept");
      }),
    ),

    t.test("keeps the one session that Moodle accepts", () =>
      trial(async (moodle, home) => {
        // The browser gives this one first: its path is longer.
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
        assert.deepEqual(
          checks.map((check) => check.cookies),
          [["MoodleSessionOther"], ["MoodleSession"]],
          "one at a time",
        );
        const site = new MoodleSite(moodle.url);
        assert.equal((await checkSession(site, cookies)).problem, null);
      }),
    ),

    t.test("says when the site wants another cookie", () =>
      trial(async (moodle, home) => {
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

test("without a browser that works, says it and changes nothing", () =>
  trial(async (moodle, home) => {
    await home.run(["calendar", "--key-file"], moodle.calendarUrl);
    const vault = readFileSync(home.file("vault.db"));
    // It starts, then refuses what a browser would accept.
    const failing = {
      MOODLE_AGENT_BROWSER: process.execPath,
      ...(isLinux && { DISPLAY: ":987" }),
    };
    const trials: [NodeJS.ProcessEnv, RegExp][] = [
      [{ MOODLE_AGENT_BROWSER: join(home.folder, "none") }, /No browser/],
      [failing, /did not start/],
    ];
    if (isLinux) {
      trials.push([{ MOODLE_AGENT_BROWSER: process.execPath }, /no screen/]);
    }
    for (const [env, expected] of trials) {
      const said = await home.fail(["signin", moodle.url], "", env);
      assert.match(said, expected);
      assert.match(said, /The calendar works without signing in/);
      assert.deepEqual(profiles(home), []);
    }
    // What a sign-in stopped by force left goes away with the next one.
    const folder = dirname(home.file("vault.db"));
    for (const pid of [99_999_999, process.pid]) {
      const profile = join(folder, `browser-${pid}-left`);
      mkdirSync(profile);
      writeFileSync(join(profile, "file"), "");
    }
    await home.fail(["signin", moodle.url], "", failing);
    assert.deepEqual(
      profiles(home),
      [join(folder, `browser-${process.pid}-left`, "file")],
      "the one of a program that still runs is left alone",
    );
    assert.deepEqual(readFileSync(home.file("vault.db")), vault);
    assert.match(await home.ask("upcoming_deadlines"), /carte du ciel/);
  }));

test("a browser from Snap cannot be used: it does not see our folder", () => {
  for (const path of ["/snap/chromium/1/chrome", "/usr/bin/snap"]) {
    assert.equal(isSnap(path), true, path);
  }
  for (const path of ["/opt/google/chrome/chrome", "/home/me/snap/chrome"]) {
    assert.equal(isSnap(path), false, path);
  }
});
