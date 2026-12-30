import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { runProgram } from "../src/keychain.ts";
import { ACCESS, FakeServices } from "./fake-services.ts";
import { add, home, moodle } from "./reminder-home.ts";
import { DAY } from "./reminders.ts";
import {
  endAll,
  onRealSystem,
  POWERSHELL,
  running,
  until,
  withCleanup,
} from "./system.ts";

const NAME = "moodle-agent-mcp";
const LABEL = `io.github.00j5y.${NAME}`;

/** The system itself says what it knows of our program, without our code. */
async function systemKnows(): Promise<boolean> {
  if (process.platform === "darwin") {
    const service = `gui/${process.getuid?.()}/${LABEL}`;
    return (await ask("/bin/launchctl", ["print", service])).code === 0;
  }
  if (process.platform === "win32") {
    const script = `if (Get-ScheduledTask -TaskName '${NAME}' -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }`;
    const { stdout } = await ask(POWERSHELL, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ]);
    assert.match(stdout, /^(yes|no)\s*$/, "the list of tasks");
    return stdout.startsWith("yes");
  }
  const service = `${NAME}.service`;
  const { stdout } = await ask("systemctl", ["--user", "is-enabled", service]);
  return !/^(not-found)?$/.test(stdout.trim());
}

/** Stops and starts it, like a user who logs out then logs in. */
async function startAgain(): Promise<void> {
  if (process.platform === "darwin") {
    const service = `gui/${process.getuid?.()}/${LABEL}`;
    await mustWork("/bin/launchctl", ["kickstart", "-k", service]);
  } else if (process.platform === "win32") {
    await endAll(home.folder);
    const script = `Start-ScheduledTask -TaskName '${NAME}' -ErrorAction Stop`;
    const args = ["-NoProfile", "-NonInteractive", "-Command", script];
    await mustWork(POWERSHELL, args);
  } else {
    const service = `${NAME}.service`;
    await mustWork("systemctl", ["--user", "stop", service]);
    // What the next session starts, and not our program by its name.
    await mustWork("systemctl", ["--user", "start", "default.target"]);
  }
}

async function ask(command: string, args: string[]) {
  const result = await runProgram(command, args);
  assert.ok(result, `${command} is missing`);
  return result;
}

async function mustWork(command: string, args: string[]): Promise<void> {
  const { code, stdout, stderr } = await ask(command, args);
  assert.equal(code, 0, `${command} ${args.join(" ")}\n${stdout}${stderr}`);
}

/** What the system says when it did not start our program. For a person. */
async function whatTheSystemSays(): Promise<string> {
  const commands: [string, string[]][] =
    process.platform === "darwin"
      ? [["/bin/launchctl", ["print", `gui/${process.getuid?.()}/${LABEL}`]]]
      : process.platform === "win32"
        ? [
            [
              POWERSHELL,
              [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                `Get-ScheduledTaskInfo -TaskName '${NAME}' | Format-List; (Get-ScheduledTask -TaskName '${NAME}').State; query session`,
              ],
            ],
          ]
        : [["systemctl", ["--user", "status", "--no-pager", NAME]]];
  const answers = await Promise.all(
    commands.map(([command, args]) => runProgram(command, args)),
  );
  return answers.map((said) => `${said?.stdout}${said?.stderr}`).join("\n");
}

test(
  "this system starts the reminders, then forgets them",
  onRealSystem,
  async (context) => {
    // On a computer that is not thrown away, this could be the user's own.
    const isLinux = process.platform === "linux";
    const hasSystemd = !isLinux || existsSync("/run/systemd/system");
    if (hasSystemd) assert.equal(await systemKnows(), false, "already there");
    // The machines that check every change must all have what we need.
    else assert.ok(!process.env.CI, "systemd is missing");

    // A folder whose name has everything that a service file could misread.
    const folder = join(home.folder, "Élève d'été 100% $HOME");
    mkdirSync(folder);
    // Only an administrator can make a link on Windows.
    if (process.platform !== "win32") {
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
    await withCleanup(
      async () => {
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
          assert.equal(home.file(`${NAME}.service`), "");
          return;
        }

        const { code, output } = await home.try(["autostart", "on"]);
        assert.equal(code, 0, `${output}\n${await whatTheSystemSays()}`);
        assert.match(output, /Done: reminders leave without a window/);
        assert.equal(await systemKnows(), true);
        const programs = () => running(home.file("autostart.json"));
        const [first, ...others] = await programs();
        assert.ok(first, "seen running");
        assert.deepEqual(others, [], "only once");
        assert.match(await home.run(["status"]), /on, and running\. Its last/);

        await startAgain();
        await until(
          async () => (await programs()).some(({ pid }) => pid !== first.pid),
          "the reminders after a new start",
        );

        const file = home.file("autostart.json");
        const off = await home.run(["autostart", "off"]);
        assert.match(off, /Stopped, and removed/);
        assert.deepEqual(await running(file), []);
        assert.equal(await systemKnows(), false);
        const left = home
          .files()
          .filter((path) => /autostart|service|plist/.test(path));
        assert.deepEqual(left, []);
        assert.match(await home.run(["status"]), /Automatic start: off\./);

        // Our folder deleted by hand: what runs ends, and the system is told.
        await home.run(["autostart", "on"]);
        assert.equal(await systemKnows(), true);
        rmSync(file);
        await until(
          async () => (await running(file)).length === 0,
          "the end of the reminders",
        );
        rmSync(dirname(file), { recursive: true, maxRetries: 5 });
        const again = await home.run(["autostart", "off"]);
        assert.match(again, /Stopped, and removed/);
        assert.equal(await systemKnows(), false);
        assert.equal(services.received.length, 0);
      },
      [
        () => home.try(["autostart", "off"]),
        () => endAll(home.folder),
        () => services.close(),
      ],
      (text) => context.diagnostic(text),
    );
  },
);
