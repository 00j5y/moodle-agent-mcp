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
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { isAtWork } from "../src/autostart.ts";
import { takeTurn, writeAutostart } from "../src/autostart-files.ts";
import { readPaths } from "../src/settings.ts";
import { cli } from "./agent.ts";
import {
  assertNothingLeft,
  isThere,
  off,
  on,
  onLinux,
  ready,
  services,
  status,
  systemd,
} from "./autostart-home.ts";
import { SECRETS } from "./fake-services.ts";
import { fastClock, preloaded } from "./fast-clock.ts";
import { leaked } from "./leaks.ts";
import { add, age, home, moodle } from "./reminder-home.ts";
import { HOUR } from "./reminders.ts";
import { until } from "./system.ts";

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
    assert.match(over, /^Stopped, and removed from what this computer starts/m);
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
