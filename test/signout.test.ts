import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { Home } from "./agent.ts";
import { terminal } from "./desktop.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { preloaded } from "./fast-clock.ts";
import { leaked } from "./leaks.ts";
import { POWERSHELL, secondsSince, timesOfPowershell } from "./system.ts";

const isWindows = process.platform === "win32";

/** No system gives such a number to a program. */
const DEAD = 99_999_999;

/**
 * What the limits of the code add up to on Windows is 53 s: 50 s for the list
 * of the programs, 3 s for a file that is held. The rest is for Node.js to
 * start. The other systems give their list at once. It once insisted for eleven
 * minutes.
 */
const SIGNOUT_MS = isWindows ? 60_000 : 20_000;

/** Lets nobody else open or erase the file, until this program is stopped. */
const HOLD = `$ErrorActionPreference = "Stop"
$file = [IO.File]::Open($env:HELD, "Open", "Read", "None")
"held"
Start-Sleep 600
$file.Close()`;

/** Writes in the profile it was given, as a browser does at its very end. */
const LATE = `const { mkdirSync, writeFileSync } = require("node:fs");
const folder = process.argv[1] + "/Default";
process.stdin.resume().on("end", () => {
  mkdirSync(folder, { recursive: true });
  writeFileSync(folder + "/Preferences", "");
});
console.log("ready");`;

/**
 * Loaded before a command: the keychain of macOS or Windows answers that it
 * keeps nothing of ours, and the true one is never asked. On Linux, a command
 * of a test finds none.
 */
const EMPTY_KEYCHAIN = `
import programs from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const { spawn } = programs;
programs.spawn = (command, args, options) =>
  command === "/usr/bin/security" || /Vault\\.Entry/.test(args)
    ? spawn(process.execPath, ["-e", "process.exit(44)"], options)
    : spawn(command, args, options);
syncBuiltinESMExports();`;

let moodle: FakeMoodle;
let home: Home;

beforeEach(async () => {
  moodle = await startFakeMoodle();
  home = new Home();
});

afterEach(async () => {
  await moodle.close();
  home.remove();
});

test("switching between the environment and the vault keeps the history", async () => {
  const env = { MOODLE_AGENT_CALENDAR_URL: moodle.calendarUrl };
  const forget = () => {
    const db = new DatabaseSync(home.file("calendar.db"));
    db.exec("UPDATE calendar SET attempted_at = 0");
    db.close();
  };
  await home.ask("upcoming_deadlines", env);
  moodle.events.shift();
  forget();
  const changes = async (env = {}) =>
    JSON.parse(await home.ask("recent_changes", env)).changes;
  const before = await changes(env);
  assert.equal(before.length, 1);

  const output = await home.run(
    ["calendar", "--key-file"],
    moodle.calendarUrl,
    env,
  );
  assert.match(output, /MOODLE_AGENT_CALENDAR_URL.*comes before/);
  assert.deepEqual(await changes(), before, "nothing lost, nothing announced");
  forget();
  assert.deepEqual(await changes(), before);
  assert.deepEqual(await changes(env), before);

  // Another calendar has its own history, and hides nothing of the first.
  const other = `${moodle.calendarUrl.replace("=all", "=courses")}`;
  assert.deepEqual(await changes({ MOODLE_AGENT_CALENDAR_URL: other }), []);
  assert.deepEqual(await changes(), before);
});

test("signing out erases everything here, and asks Moodle nothing", async () => {
  await home.run(["calendar", "--key-file"], moodle.calendarUrl);
  await home.run(["key", moodle.url], moodle.key);
  await home.ask("upcoming_deadlines");
  await home.ask("my_courses");
  assert.notEqual(home.file("requests.db"), "");
  const kept = () =>
    home.files().map((path) => leaked(["carte du ciel"], readFileSync(path)));
  assert.ok(kept().flat().length > 0);
  moodle.requests.length = 0;
  const output = await home.run(["signout"]);
  assert.match(output, /Nothing was sent to Moodle.*until it expires/);
  assert.deepEqual(moodle.requests, []);
  assert.deepEqual(kept().flat(), []);
  for (const path of home.files()) {
    assert.deepEqual(leaked([...moodle.secrets], readFileSync(path)), [], path);
  }
  assert.equal(home.file("vault.key"), "");
  assert.equal(home.file("requests.db"), "");
  assert.match(await home.ask("connection_status"), /^Not configured/);
  await home.run(["signout"]); // Again: nothing to erase is not a failure.
});

test("signing out names the browser profile it could not erase", async (t) => {
  home.env = terminal(home);
  await home.run(["calendar", "--key-file"], moodle.calendarUrl);
  const folder = dirname(home.file("vault.db"));
  // Not a name that other tests, on the same computer, look for or use.
  const mark = randomUUID();
  const leave = (pid: number) => {
    const profile = join(folder, `browser-${pid}-${mark}`);
    mkdirSync(join(profile, "Default"), { recursive: true });
    writeFileSync(join(profile, "Default", "Visited"), "");
    return profile;
  };
  const times: string[] = [];
  /** The times are only needed when something fails: they take some too. */
  const check = async (isTrue: boolean, message: string) => {
    if (isTrue) return;
    const detail = isWindows ? `. ${await timesOfPowershell(home.env)}` : "";
    assert.fail(`${message}. Signing out: ${times.join(", ")}${detail}`);
  };
  const refused = async (profile: string) => {
    const asked = Date.now();
    const said = await home.fail(["signout"]);
    const isInTime = Date.now() - asked < SIGNOUT_MS;
    times.push(secondsSince(asked));
    await check(isInTime, "it insists for too long");
    assert.match(said, /^Erased .*Not everything .*signout.* by hand: /s);
    assert.ok(said.includes(profile), said);
    assert.ok(existsSync(join(profile, "Default", "Visited")));
  };
  // Its number may belong to another program by now: no way to know.
  const used = leave(process.pid);
  const alone = leave(DEAD);
  await refused(used);
  await check(!existsSync(alone), "the others are not erased");
  rmSync(used, { recursive: true });

  if (isWindows) {
    // A program, as a browser that is closing, still has one of its files.
    const visited = join(leave(DEAD), "Default", "Visited");
    const holder = spawn(POWERSHELL, ["-NoProfile", "-Command", HOLD], {
      env: { ...process.env, HELD: visited },
    });
    t.after(() => holder.kill());
    await once(holder.stdout, "data");
    await refused(alone);
    assert.equal(holder.exitCode, null, "it still had the file");
    holder.kill();
    await once(holder, "close");
  } else {
    // The program that opened this browser has died, not the browser yet.
    const lock = join(leave(DEAD), "SingletonLock");
    symlinkSync(`some-host-${process.pid}`, lock);
    await refused(alone);
    rmSync(lock);
    symlinkSync(`some-host-${DEAD}`, lock);
    await home.run(["signout"]);
    assert.equal(existsSync(alone), false);

    // Something in it cannot be erased. An administrator could.
    if (process.getuid?.() !== 0) {
      chmodSync(join(leave(DEAD), "Default"), 0o500);
      await refused(alone);
      chmodSync(join(alone, "Default"), 0o700);
    }
  }
  // The browser has taken its link away and holds no file, but has not ended.
  const program = spawn(process.execPath, ["-e", LATE, leave(DEAD)]);
  t.after(() => program.kill());
  await once(program.stdout, "data");
  await refused(alone);
  program.stdin.end();
  await once(program, "close");
  assert.ok(existsSync(join(alone, "Default", "Preferences")));
  assert.match(await home.run(["signout"]), /^Erased /);
  assert.equal(existsSync(alone), false);
  t.diagnostic(`signing out: ${times.join(", ")}`);
});

test("signing out works even when nothing can be read any more", async () => {
  await home.run(["calendar", "--key-file"], moodle.calendarUrl);
  await home.ask("upcoming_deadlines");
  for (const name of ["vault.db", "calendar.db"]) {
    writeFileSync(home.file(name), "damaged ".repeat(1000));
  }
  const damaged = await home.fail(["calendar"], moodle.calendarUrl);
  assert.match(damaged, /saved secrets was damaged.*erase it.* signout\b/);
  // Its key can be in either place.
  const env = { NODE_OPTIONS: preloaded(EMPTY_KEYCHAIN) };
  const erased = await home.run(["signout"], "", env);
  assert.match(erased, /^Erased from this computer/);
  assert.deepEqual(home.files(), []);
  await home.run(["calendar", "--key-file"], moodle.calendarUrl);
  rmSync(home.file("vault.key"));
  assert.match(await home.run(["status"]), /no longer where it was.*signout/);
  await home.run(["signout"]);
  await home.run(["calendar", "--key-file"], moodle.calendarUrl);
});
