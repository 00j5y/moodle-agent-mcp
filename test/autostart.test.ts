import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { isAtWork } from "../src/autostart.ts";
import { takeTurn, writeAutostart } from "../src/autostart-files.ts";
import { messagesFor } from "../src/messages.ts";
import { readPaths } from "../src/settings.ts";
import { cli } from "./agent.ts";
import { ACCESS, FakeServices, SECRETS } from "./fake-services.ts";
import { fastClock, preloaded } from "./fast-clock.ts";
import { Keyring } from "./keyring.ts";
import { leaked } from "./leaks.ts";
import { add, age, home, moodle } from "./reminder-home.ts";
import { HOUR } from "./reminders.ts";
import { until } from "./system.ts";
import { Systemd } from "./systemd.ts";

const onLinux = {
  skip:
    process.platform !== "linux" &&
    "the program that starts the others cannot be imitated here",
};

let services: FakeServices;
let systemd: Systemd;

beforeEach(async () => {
  services = await FakeServices.start();
  systemd = new Systemd();
  systemd.give(services.env);
  Object.assign(home.env, services.env, systemd.env);
  // What starts by itself does not have the variables of the terminal.
  delete home.env.MOODLE_AGENT_CALENDAR_URL;
});

afterEach(async () => {
  systemd.remove();
  await services.close();
});

const connected = () =>
  home.run(["calendar", "--key-file"], moodle.calendarUrl);

/** A calendar, and Telegram to receive the reminders. */
async function ready(): Promise<void> {
  await connected();
  const { telegramToken, telegramChat } = ACCESS.telegram;
  await home.run(
    ["destination", "add", "telegram"],
    `${telegramToken}\n${telegramChat}\n`,
  );
}

const on = () => home.run(["autostart", "on"]);
const off = () => home.run(["autostart", "off"]);
const status = () => home.run(["status"]);

/** The files that belong to the automatic start. */
const files = () =>
  home
    .files()
    .map((path) => basename(path))
    .filter((name) => /autostart|service/.test(name))
    .sort();

const isThere = (pid: number) => {
  try {
    return pid > 0 && process.kill(pid, 0);
  } catch {
    return false;
  }
};

function assertNothingLeft(at = ""): void {
  assert.deepEqual(files(), [], at);
  assert.equal(systemd.isEnabled, false, at);
  assert.equal(isThere(systemd.pid), false, at);
}

/** Loaded before the command: a wait for something else lasts no time. */
const HURRIED = `
import timers from "node:timers/promises";
import { syncBuiltinESMExports } from "node:module";
const now = Date.now;
const sleep = timers.setTimeout;
let skipped = 0;
Date.now = () => now() + skipped;
timers.setTimeout = (ms, ...rest) => {
  if (ms === 200) skipped += 10_000;
  return sleep(ms, ...rest);
};
syncBuiltinESMExports();`;

test(
  "reminders leave without a terminal, until it is turned off",
  onLinux,
  async () => {
    await ready();
    const before = await status();
    assert.match(before, /Automatic start: off\..* autostart on$/m);
    // The line above says how. This one would still say it once it is on.
    assert.match(before, /^telegram: reminders have never been looked for\.$/m);
    add("TP1", 5 * HOUR);
    age();
    const said = await on();
    assert.match(
      said,
      /Done: reminders leave without a window.* autostart off$/m,
    );
    const [message] = services.take();
    assert.match(message?.body ?? "", /TP1/, "sent by the first pass");
    assert.match(
      await status(),
      /^Automatic start: on, and running\. Its last pass: .*\d\d:\d\d.*\.$/m,
    );

    // The user logs out, then logs in again.
    const first = systemd.pid;
    systemd.user("logout");
    assert.equal(isThere(first), false);
    assert.match(
      await status(),
      /^Automatic start: on, but not running now\..* autostart on Its last pass: /m,
    );
    add("Quiz", 5 * HOUR);
    age();
    systemd.user("login");
    await until(() => services.received.length > 0, "the reminder");
    assert.match(services.take()[0]?.body ?? "", /Quiz/);
    const { pid } = systemd;
    assert.ok(isThere(pid));

    const over = await off();
    assert.match(over, /^Stopped, and removed from what this computer starts/);
    assert.equal(isThere(pid), false);
    assertNothingLeft();
    assert.match(await status(), /Automatic start: off\./);
    assert.match(await off(), /nothing to stop/);
    assert.equal(systemd.log, "", "nothing in the journal of the system");
    add("Exam", 5 * HOUR);
    age();
    systemd.user("login");
    assert.deepEqual(services.take(), []);
  },
);

test(
  "each reminder leaves when it is due, the terminal gets none",
  onLinux,
  async () => {
    await ready();
    await home.run(["settings", "destinations", "terminal", "telegram"]);
    add("TP1", 4 * HOUR);
    systemd.give({
      ...services.env,
      NODE_OPTIONS: `${services.env.NODE_OPTIONS} ${preloaded(fastClock(20))}`,
    });
    await on();
    await until(() => !isThere(systemd.pid), "its end");
    const bodies = services.take().map(({ body }) => body);
    // As soon as it is seen, since it is near, then 3 hours before.
    assert.equal(bodies.length, 2, bodies.join("\n"));
    assert.ok(bodies.every((body) => body.includes("TP1")));
    assert.equal(systemd.log, "");
    assert.match(
      await status(),
      /^terminal: reminders have never been looked for\..* watch$/m,
    );
  },
);

test("turned on again, it is replaced: only one runs", onLinux, async () => {
  await ready();
  await on();
  const first = systemd.pid;
  await on();
  const second = systemd.pid;
  assert.notEqual(second, first);
  assert.equal(isThere(first), false);
  assert.ok(isThere(second));
  // Started by hand next to it, another one leaves.
  const child = spawn(
    process.execPath,
    [cli, "autostart", "run", home.file("autostart.json")],
    { env: home.env },
  );
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  assert.ok(isThere(second));
  await off();
  assertNothingLeft();
});

test(
  "without our file, what the system knows is replaced",
  onLinux,
  async () => {
    await ready();
    await on();
    const { pid } = systemd;
    rmSync(home.file("autostart.json"));
    writeFileSync(
      home.file("autostart-last.json"),
      JSON.stringify({ id: "old", endedAt: Date.UTC(2020, 1), problem: null }),
    );
    assert.doesNotMatch(await on(), /2020/);
    assert.equal(isThere(pid), false);
    assert.ok(isThere(systemd.pid));
    assert.match(await status(), /on, and running/);
  },
);

test("a locked keychain is not asked at each pass", onLinux, async () => {
  const keyring = new Keyring();
  const { PATH = "", ...others } = keyring.env;
  home.env.PATH = [PATH, home.env.PATH].join(delimiter);
  Object.assign(home.env, others);
  try {
    await home.run(["calendar"], moodle.calendarUrl);
    const { discordWebhook } = ACCESS.discord;
    await home.run(["destination", "add", "discord"], discordWebhook);
    // The system starts it without what gives access to the keychain.
    assert.match(await on(), /Done: .*\n.*No keychain answers/);

    systemd.user("logout");
    keyring.set("locked");
    systemd.give({
      ...services.env,
      ...keyring.env,
      NODE_OPTIONS: `${services.env.NODE_OPTIONS} ${preloaded(fastClock(6))}`,
    });
    systemd.user("login");
    await until(() => !isThere(systemd.pid), "its end");
    const text = readFileSync(home.file("autostart-last.json"), "utf8");
    const { endedAt, problem } = JSON.parse(text);
    assert.equal(problem.code, "keychainRefused");
    // Once more after 5 minutes, then every hour.
    assert.equal(Math.round((endedAt - Date.now()) / HOUR), 4);
  } finally {
    keyring.remove();
  }
});

test("nothing starts before there is something to send", onLinux, async () => {
  assert.match(await home.fail(["autostart", "on"]), /calendar/);
  await connected();
  const nowhere = await home.fail(["autostart", "on"]);
  assert.match(nowhere, /nowhere to send reminders.*destination add discord/);
  assert.equal(systemd.calls, "");
  assertNothingLeft();
  assert.doesNotMatch(await status(), /Automatic start/, "nothing to offer");
});

test(
  "a system that starts nothing is explained, and nothing is left",
  onLinux,
  async () => {
    await ready();
    systemd.set("absent");
    const absent = await home.fail(["autostart", "on"]);
    assert.match(
      absent,
      /takes a session with systemd.*Nothing was changed.* watch$/m,
    );
    assertNothingLeft("absent");

    // Neither this program.
    const missing = await home.fail(["autostart", "on"], "", {
      PATH:
        dirname(process.execPath) === "/usr/bin"
          ? "/nowhere"
          : dirname(process.execPath),
    });
    assert.match(missing, /takes a session with systemd/);
    assertNothingLeft("missing");

    systemd.set("refusing");
    const refused = await home.fail(["autostart", "on"]);
    assert.match(refused, /refused to change what it starts \(systemctl 1\)/);
    assert.doesNotMatch(refused, /Access denied/);
    assertNothingLeft("refusing");

    systemd.set("idle");
    const idle = await home.fail(["autostart", "on"], "", {
      NODE_OPTIONS: `${services.env.NODE_OPTIONS} ${preloaded(HURRIED)}`,
    });
    assert.match(
      idle,
      /accepted, but nothing started: it was turned off again/,
    );
    assertNothingLeft("idle");
    assert.match(await status(), /Automatic start: off/);
  },
);

test("Ctrl+C during the first pass turns it off again", onLinux, async () => {
  await ready();
  systemd.set("idle");
  const child = spawn(process.execPath, [cli, "autostart", "on"], {
    env: home.env,
  });
  let said = "";
  child.stderr.setEncoding("utf8").on("data", (text) => {
    said += text;
  });
  await until(() => systemd.isEnabled, "its start");
  child.kill("SIGINT");
  const [code] = await once(child, "close");
  assert.equal(code, 1);
  assert.match(said, /Cancelled/);
  assertNothingLeft();
});

test("the state says why nothing leaves", onLinux, async () => {
  await ready();
  await on();
  // Stopped the hard way: the next one can still start.
  process.kill(systemd.pid, "SIGKILL");
  await until(() => !isThere(systemd.pid), "its end");
  assert.match(await status(), /on, but not running now/);
  systemd.user("login");
  await until(async () => /on, and running/.test(await status()), "its start");

  // The program was moved, or its Node.js was replaced.
  const file = home.file("autostart.json");
  const known = JSON.parse(readFileSync(file, "utf8"));
  for (const name of ["node", "program"]) {
    const gone = join(home.folder, "gone", name);
    writeFileSync(file, JSON.stringify({ ...known, [name]: gone }));
    const said = await status();
    assert.match(said, /Automatic start: broken/);
    assert.ok(said.includes(gone), said);
  }
  // Turned off, but the system still starts it: it leaves at once.
  add("TP1", 5 * HOUR);
  age();
  systemd.user("logout");
  writeFileSync(file, JSON.stringify({ ...known, id: "" }));
  systemd.user("login");
  await until(() => !isThere(systemd.pid), "its end");
  assert.deepEqual(services.take(), []);
  assert.match(
    await status(),
    /Automatic start: stopped, but the system may still know it/,
  );
  await on();
  assert.match(await status(), /on, and running/);

  // The key that opens our secrets was lost: told with the last pass.
  rmSync(home.file("vault.key"));
  systemd.user("logout");
  systemd.user("login");
  const { problems } = messagesFor("en", (name) => name);
  const [lost = ""] = problems.vaultKeyMissing("").split(":");
  await until(async () => {
    const [, last = ""] = (await status()).split("Its last pass");
    return last.includes(lost);
  }, "the problem");

  writeFileSync(file, "{");
  assert.match(await status(), /Automatic start: off/);
  await off();
  assertNothingLeft();
});

test(
  "a stop that the system does not follow is not forgotten",
  onLinux,
  async () => {
    await ready();
    await on();
    const { pid } = systemd;
    // As if its files were lost: it stops by itself.
    systemd.set("absent");
    await off();
    assert.equal(isThere(pid), false);
    assert.deepEqual(files(), []);
  },
);

test(
  "a newer version of the program is started again by the system",
  onLinux,
  async () => {
    await ready();
    await on();
    systemd.user("logout");
    const db = new DatabaseSync(home.file("calendar.db"));
    db.exec("PRAGMA user_version = 999");
    db.close();
    const { code } = await home.try([
      "autostart",
      "run",
      home.file("autostart.json"),
    ]);
    assert.equal(code, 1, "a failure for the system, that tries again");
  },
);

test("what the system and our files hold has no secret", onLinux, async () => {
  const odd = join(home.folder, "Élodie d'Amiens %h $HOME");
  mkdirSync(odd);
  home.env.XDG_DATA_HOME = odd;
  symlinkSync(process.execPath, join(odd, "node"));
  home.env.PATH = [odd, home.env.PATH].join(delimiter);
  await ready();
  add("TP1", 5 * HOUR);
  const said = await home.run(["autostart", "on", "--lang", "fr"], "", {
    MOODLE_AGENT_CALENDAR_URL: moodle.calendarUrl,
    MOODLE_AGENT_TIMEZONE: "Asia/Tokyo",
  });
  assert.match(said, /Terminé : les rappels partent sans fenêtre/);
  assert.match(services.take()[0]?.body ?? "", /TP1/);
  const [unit, record] = [".service", "autostart.json"].map((name) =>
    readFileSync(home.file(name), "utf8"),
  );
  const { env, node } = JSON.parse(record ?? "");
  assert.equal(node, join(odd, "node"), "the path that stays after an update");
  assert.equal(env.MOODLE_AGENT_LANG, "fr");
  assert.equal(env.HOME, home.env.HOME, "the system may give another one");
  assert.equal(env.MOODLE_AGENT_TIMEZONE, "Asia/Tokyo");
  assert.equal(env.MOODLE_AGENT_CALENDAR_URL, undefined);
  const last = readFileSync(home.file("autostart-last.json"), "utf8");
  const all = [unit, record, last, systemd.calls, systemd.log].join("\n");
  assert.deepEqual(
    leaked([...SECRETS, ...moodle.secrets, "authtoken"], all),
    [],
  );
  await off();
  assertNothingLeft();
});

test("another copy of this program at work is not this one", () => {
  const paths = readPaths(home.env);
  const { autostartFile } = paths;
  const autostart = { id: "1", node: process.execPath, env: {} };
  const program = process.argv[1] ?? "";
  writeAutostart(autostartFile, { ...autostart, program });
  assert.equal(isAtWork(paths), false, "nothing runs");
  const turn = takeTurn(autostartFile);
  assert.equal(isAtWork(paths), true);
  writeAutostart(autostartFile, { ...autostart, program: "/other/cli.js" });
  assert.equal(isAtWork(paths), false);
  turn?.close();
});

test("signing out stops it, and says what agents keep", onLinux, async () => {
  await ready();
  await on();
  const { pid } = systemd;
  const said = await home.run(["signout"]);
  assert.match(said, /Erased from this computer/);
  assert.match(
    said,
    /claude mcp remove --scope user moodle\n.*codex mcp remove moodle/,
  );
  assert.equal(isThere(pid), false);
  assertNothingLeft();
  assert.ok(home.isVaultEmpty());
  rmSync(home.env.XDG_DATA_HOME ?? "", { recursive: true });
  assert.match(await off(), /nothing to stop/);
  assert.ok(!existsSync(home.env.XDG_DATA_HOME ?? ""), "nothing is written");
});

test("signing out tells a stop that the system refused", onLinux, async () => {
  await ready();
  await on();
  const { pid } = systemd;
  systemd.set("holding");
  const said = await home.fail(["signout"]);
  assert.match(said, /refused to change what it starts/);
  assert.ok(home.isVaultEmpty(), "the rest is erased");
  await until(() => !isThere(pid), "its end");
});
