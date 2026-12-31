import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  moduleOfWindows,
  POWERSHELL,
  type Result,
  runProgram,
} from "../src/keychain.ts";
import { ACCESS, FakeServices } from "./fake-services.ts";
import { add, home, moodle } from "./reminder-home.ts";
import { DAY } from "./reminders.ts";
import {
  endAll,
  onRealSystem,
  running,
  secondsSince,
  until,
  withCleanup,
} from "./system.ts";

const NAME = "moodle-agent-mcp";
const UNIT = `${NAME}.service`;
const LABEL = `io.github.00j5y.${NAME}`;
const DOMAIN = `gui/${process.getuid?.()}`;
const SERVICE = `${DOMAIN}/${LABEL}`;
const isMac = process.platform === "darwin";
const isWindows = process.platform === "win32";

/** What the system says of our program, without our code: no secret in it. */
interface Said {
  isKnown: boolean;
  /** Whole, for a computer where nobody can look. */
  answer: string;
}

async function whatTheSystemSays(): Promise<Said> {
  if (isMac) {
    const said = await ask("/bin/launchctl", ["print", SERVICE]);
    return { isKnown: said.code === 0, answer: shown(said) };
  }
  if (isWindows) {
    const said = await ask(
      ...inPowershell(`$task = Get-ScheduledTask -TaskName '${NAME}' -ErrorAction SilentlyContinue
if (-not $task) { 'no'; exit 0 }
"yes, $($task.State)"
Get-ScheduledTaskInfo -TaskName '${NAME}' | Format-List LastRunTime, LastTaskResult, NumberOfMissedRuns`),
    );
    assert.match(said.stdout, /^(yes, \w+|no)\s/, shown(said));
    return { isKnown: said.stdout.startsWith("yes"), answer: shown(said) };
  }
  const known = await ask("systemctl", ["--user", "is-enabled", UNIT]);
  const state = ["--user", "status", "--no-pager", "--lines=20", UNIT];
  return {
    isKnown: !/^(not-found)?$/.test(known.stdout.trim()),
    answer: `${shown(known)}\n${shown(await ask("systemctl", state))}`,
  };
}

async function assertKnown(expected: boolean, what: string): Promise<void> {
  const { isKnown, answer } = await whatTheSystemSays();
  assert.equal(isKnown, expected, `${what}. ${answer}`);
}

/**
 * With the last thing that the system said meanwhile, when it takes long: a
 * command that fails takes away what it had asked for, and the reason with it.
 */
async function turnOn() {
  let last = "nothing was known";
  let isOver = false;
  const command = home.try(["autostart", "on"]).finally(() => {
    isOver = true;
  });
  const look = async () => {
    for (;;) {
      await Promise.race([command, sleep(5_000, null, { ref: false })]);
      if (isOver) return;
      const { isKnown, answer } = await whatTheSystemSays();
      if (isKnown) last = answer;
    }
  };
  const [result] = await Promise.all([command, look()]);
  return { ...result, last };
}

/**
 * Stops and starts it, like a user who logs out then logs in. macOS makes one
 * that it stopped wait for a minute, unless it had forgotten it: a new session
 * knows nothing, and reads the file that is there.
 */
async function startAgain(): Promise<void> {
  if (isMac) {
    const [plist, ...others] = home
      .files()
      .filter((path) => path.endsWith(`${LABEL}.plist`));
    assert.ok(plist && others.length === 0, "one file for macOS");
    await mustWork("/bin/launchctl", ["bootout", SERVICE]);
    await until(
      async () => !(await whatTheSystemSays()).isKnown,
      "macOS to forget it",
    );
    await mustWork("/bin/launchctl", ["bootstrap", DOMAIN, plist]);
  } else if (isWindows) {
    await endAll(home.folder);
    await mustWork(
      ...inPowershell(
        `Start-ScheduledTask -TaskName '${NAME}' -ErrorAction Stop`,
      ),
    );
  } else {
    await mustWork("systemctl", ["--user", "stop", UNIT]);
    // What the next session starts, and not our program by its name.
    await mustWork("systemctl", ["--user", "start", "default.target"]);
  }
}

function inPowershell(script: string): [string, string[]] {
  const modules = ["Microsoft.PowerShell.Utility", "ScheduledTasks"];
  const all = [...modules.map(moduleOfWindows), script].join("\n");
  return [POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", all]];
}

async function ask(command: string, args: string[]) {
  const result = await runProgram(command, args);
  assert.ok(result, `${command} is missing`);
  return result;
}

const shown = ({ code, stdout, stderr }: Result) =>
  `The system: code ${code}, answer « ${stdout.trim()} », error « ${stderr.trim()} »`;

async function mustWork(command: string, args: string[]): Promise<void> {
  const result = await ask(command, args);
  assert.equal(
    result.code,
    0,
    `${command} ${args.join(" ")}\n${shown(result)}`,
  );
}

test(
  "this system starts the reminders, then forgets them",
  onRealSystem,
  async (context) => {
    // On a computer that is not thrown away, this could be the user's own.
    const isLinux = process.platform === "linux";
    const hasSystemd = !isLinux || existsSync("/run/systemd/system");
    if (hasSystemd) await assertKnown(false, "nothing is there yet");
    // The machines that check every change must all have what we need.
    else assert.ok(!process.env.CI, "systemd is missing");

    // A folder whose name has everything that a service file could misread.
    const folder = join(home.folder, "Élève d'été 100% $HOME");
    mkdirSync(folder);
    // Only an administrator can make a link on Windows.
    if (!isWindows) {
      symlinkSync(process.execPath, join(folder, "node"));
      home.env.PATH = [folder, process.env.PATH].join(delimiter);
    }
    Object.assign(home.env, {
      HOME: folder,
      USERPROFILE: folder,
      LOCALAPPDATA: join(folder, "local"),
      XDG_DATA_HOME: join(folder, "data"),
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    });
    delete home.env.MOODLE_AGENT_CALENDAR_URL;

    // Too far to be sent: what the system starts would reach the real service.
    add("TP1", 60 * DAY);
    const services = await FakeServices.start();
    let hasFailed = false;
    const tell = async (when: string) => {
      const said = await whatTheSystemSays().catch((error) => ({
        answer: `${error}`,
      }));
      context.diagnostic(`${when}. ${said.answer}`);
    };
    const run = async (steps: () => Promise<void>) => {
      try {
        await steps();
      } catch (error) {
        hasFailed = hasSystemd;
        if (hasFailed) await tell("when it failed");
        throw error;
      }
    };
    await withCleanup(
      () =>
        run(async () => {
          await home.run(["calendar", "--key-file"], moodle.calendarUrl);
          const { telegramToken, telegramChat } = ACCESS.telegram;
          await home.run(
            ["destination", "add", "telegram"],
            `${telegramToken}\n${telegramChat}\n`,
            services.env,
          );
          if (!hasSystemd) {
            const said = await home.fail(["autostart", "on"]);
            assert.match(said, /takes a session with systemd/);
            assert.equal(home.file("autostart.json"), "");
            assert.equal(home.file(UNIT), "");
            return;
          }

          const { code, output, last } = await turnOn();
          assert.equal(code, 0, `${output}\nBefore it gave up: ${last}`);
          assert.match(output, /Done: reminders leave without a window/);
          await assertKnown(true, "turned on");
          // On Windows, the task only starts the program: it must outlive it.
          if (isWindows) {
            await until(
              async () => /yes, Ready/.test((await whatTheSystemSays()).answer),
              "the end of the task",
            );
          }
          // Told by the file that it holds, whatever the list of programs shows.
          const asked = Date.now();
          const status = await home.run(["status"]);
          context.diagnostic(`the status took ${secondsSince(asked)}`);
          assert.match(status, /on, and running\. Its last/);
          const programs = () => running(home.file("autostart.json"));
          const [first, ...others] = await programs();
          assert.ok(
            first,
            "it runs, but the list of programs does not show it",
          );
          assert.deepEqual(others, [], "only once");

          await startAgain();
          await until(
            async () => (await programs()).some(({ pid }) => pid !== first.pid),
            "the reminders after a new start",
          );

          const file = home.file("autostart.json");
          const off = await home.run(["autostart", "off"]);
          assert.match(off, /Stopped, and removed/);
          assert.deepEqual(await running(file), []);
          await assertKnown(false, "turned off");
          const left = home
            .files()
            .filter((path) => /autostart|service|plist/.test(path));
          assert.deepEqual(left, []);
          assert.match(await home.run(["status"]), /Automatic start: off\./);

          // Our folder deleted by hand: what runs ends, and the system is told.
          await home.run(["autostart", "on"]);
          await assertKnown(true, "turned on again");
          rmSync(file);
          await until(
            async () => (await running(file)).length === 0,
            "the end of the reminders",
          );
          rmSync(dirname(file), { recursive: true, maxRetries: 5 });
          const again = await home.run(["autostart", "off"]);
          assert.match(again, /Stopped, and removed/);
          await assertKnown(false, "turned off without our folder");
          assert.equal(services.received.length, 0);
        }),
      [
        () => home.try(["autostart", "off"]),
        () => endAll(home.folder),
        () => hasFailed && tell("after the cleaning up"),
        () => services.close(),
      ],
      (text) => context.diagnostic(text),
    );
  },
);
