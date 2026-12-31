import {
  existsSync,
  lstatSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  moduleOfWindows,
  POWERSHELL,
  type Result,
  type Run,
  runProgram,
} from "./keychain.ts";
import { createPrivately, fileProblem, readText } from "./private-file.ts";
import { Problem } from "./problem.ts";
import { configFolder, homeFolder, type Paths } from "./settings.ts";

const NAME = "moodle-agent-mcp";
const LABEL = `io.github.00j5y.${NAME}`;
/** How long macOS takes to forget a program that it stops. */
const FORGET_MS = 20_000;
/** Whoever asks for the state waits for this answer: systemd gives it at once. */
const OWNER_MS = 10_000;

/** What the system starts: `node program autostart run file`. */
export interface Started {
  node: string;
  program: string;
  file: string;
}

/**
 * Whose reminders the system starts. There is only one of them for a user, who
 * may have our program in several places, or with other folders.
 */
export type Owner = "ours" | "other" | "none";

/**
 * What starts a program when this user logs in to the computer. It never needs
 * the rights of an administrator, and never sees a secret.
 */
export interface Startup {
  /** Starts it now too. */
  install(started: Started): Promise<void>;
  /**
   * Ours is what leads to our folder, even when our own files are gone. Null
   * when the system does not answer.
   */
  owner(): Promise<Owner | null>;
  /**
   * Stops it too, where the system can, whoever its owner is. Does nothing when
   * it is not there. Returns false when the system does not answer.
   */
  uninstall(): Promise<boolean>;
  /** Erases what is of our folder alone, without a word to the system. */
  forget(): void;
}

export function systemStartup(
  { folder, autostartFile }: Paths,
  platform: NodeJS.Platform = process.platform,
  run: Run = runProgram,
): Startup {
  if (platform === "darwin") return launchAgent(autostartFile, run);
  if (platform === "win32") return scheduledTask(autostartFile, run);
  return systemdService(join(folder, `${NAME}.service`), run);
}

/** A service of this user alone, in our folder: systemd only links to it. */
function systemdService(unit: string, run: Run): Startup {
  const service = `${NAME}.service`;
  const systemctl = (...args: string[]) =>
    run("systemctl", ["--user", ...args]);
  // What tells systemd to start it: links to our file, in the folder that it
  // reads. It may not have our variables.
  const { XDG_CONFIG_HOME: _, ...usual } = process.env;
  const links = [configFolder(process.env), configFolder(usual)].flatMap(
    (folder) =>
      ["", "default.target.wants"].map((part) =>
        join(folder, "systemd", "user", part, service),
      ),
  );
  const isOurs = (path: string) => endOf(path) === unit;
  return {
    async install({ node, program, file }) {
      // Its `:` keeps every `$` as it is. Through a shell, since systemd takes no
      // quote in the path of what it starts.
      const words = [":/bin/sh", "-c", 'exec "$0" "$@"', node, program];
      words.push("autostart", "run", file);
      write(
        unit,
        `[Unit]
Description=Moodle reminders (${NAME})

[Service]
ExecStart=${words.map(asUnitWord).join(" ")}
Restart=on-failure
RestartSec=60

[Install]
WantedBy=default.target
`,
      );
      const result = await systemctl("enable", "--now", unit);
      // A container, a very old system, or one that starts with another program.
      if (!result || /bus|booted/i.test(result.stderr)) {
        rmSync(unit, { force: true });
        throw new Problem("autostartMissing");
      }
      accept("systemctl", result);
    },
    async owner() {
      const known = links.filter(isThere);
      if (known.length > 0) return known.every(isOurs) ? "ours" : "other";
      // It may read another folder than the ones that we know.
      const property = ["--property=FragmentPath", "--value"];
      const args = ["--user", "show", ...property, service];
      const result = await run("systemctl", args, "", OWNER_MS);
      if (result?.code === 0) {
        const path = result.stdout.trim();
        if (!path) return "none";
        return isOurs(path) ? "ours" : "other";
      }
      // Without systemd, nothing starts. Nor when it was never asked to.
      return result && existsSync(unit) ? null : "none";
    },
    async uninstall() {
      let hasAnswered = true;
      const result = await systemctl("disable", "--now", service);
      if (result?.code !== 0) {
        const known = await systemctl("is-enabled", service);
        const state = known?.stdout.trim();
        if (state && state !== "not-found") accept("systemctl", result);
        // Without systemd, nothing starts. An older one has no word for it.
        hasAnswered =
          !known || Boolean(state) || /no such file/i.test(known.stderr);
        // Once our file is gone, it neither stops it nor removes the links.
        if (links.some(isThere)) await systemctl("stop", service);
      }
      for (const path of [...links, unit]) rmSync(path, { force: true });
      await systemctl("daemon-reload");
      await systemctl("reset-failed", service);
      return hasAnswered;
    },
    forget() {
      for (const path of [...links.filter(isOurs), unit]) {
        rmSync(path, { force: true });
      }
    },
  };
}

/** Even a link to a file that is gone. */
function isThere(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/** Where links lead, even when nothing is there any more. */
function endOf(path: string, left = 5): string {
  try {
    const next = resolve(dirname(path), readlinkSync(path));
    return left > 0 ? endOf(next, left - 1) : next;
  } catch {
    return path;
  }
}

/** `%` has a meaning of its own there. */
function asUnitWord(word: string): string {
  return JSON.stringify(word).replaceAll("%", "%%");
}

function launchAgent(ours: string, run: Run): Startup {
  const folder = join(homeFolder(process.env), "Library", "LaunchAgents");
  const plist = join(folder, `${LABEL}.plist`);
  const domain = `gui/${process.getuid?.()}`;
  const service = `${domain}/${LABEL}`;
  const launchctl = (...args: string[]) => run("/bin/launchctl", args);
  return {
    async install({ node, program, file }) {
      const words = [node, program, "autostart", "run", file];
      write(
        plist,
        `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${words.map((word) => `    ${asXml(word)}`).join("\n")}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Background</string>
</dict>
</plist>
`,
      );
      // The user may have turned it off in the settings of macOS.
      await launchctl("enable", service);
      const result = await launchctl("bootstrap", domain, plist);
      // From another computer, without a session opened on the screen.
      if (!result || /domain/i.test(result.stderr)) {
        rmSync(plist, { force: true });
        throw new Problem("autostartMissing");
      }
      accept("launchctl", result);
    },
    // It is read at each login: without it, nothing starts.
    async owner() {
      const text = readText(plist);
      if (text === null) return "none";
      return text.includes(asXml(ours)) ? "ours" : "other";
    },
    async uninstall() {
      const result = await launchctl("bootout", service);
      const deadline = Date.now() + FORGET_MS;
      for (;;) {
        const known = await launchctl("print", service);
        if (known?.code !== 0) {
          rmSync(plist, { force: true });
          return typeof known?.code === "number";
        }
        if (Date.now() > deadline) return refuse("launchctl", result);
        await sleep(200);
      }
    },
    forget() {},
  };
}

function asXml(word: string): string {
  const text = word
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `<string>${text}</string>`;
}

const MODULES = ["Microsoft.PowerShell.Utility", "ScheduledTasks"]
  .map(moduleOfWindows)
  .join("\n");
/** What it needs comes from standard input: nothing to escape in the script. */
const INSTALL_TASK = `${MODULES}
$ErrorActionPreference = 'Stop'
$given = [Console]::In.ReadToEnd() | ConvertFrom-Json
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $given.command -Argument $given.arguments
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName '${NAME}' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName '${NAME}'`;
/** Ours alone: this name, at the root. Another trouble than its absence stops. */
const FIND_TASK = `${MODULES}
$ErrorActionPreference = 'Stop'
try {
  $task = Get-ScheduledTask -TaskPath '\\' -TaskName '${NAME}'
} catch {
  if ($_.CategoryInfo.Category -ne 'ObjectNotFound') { throw }
  'none'
  exit 0
}`;
/** Windows takes capital letters and small ones for the same folder. */
const OWNER_OF_TASK = `${FIND_TASK}
$given = [Console]::In.ReadToEnd() | ConvertFrom-Json
$found = "$($task.Actions.Arguments)".IndexOf($given.file, [StringComparison]::OrdinalIgnoreCase)
if ($found -ge 0) { 'ours' } else { 'other' }`;
const UNINSTALL_TASK = `${FIND_TASK}
Unregister-ScheduledTask -TaskPath '\\' -TaskName '${NAME}' -Confirm:$false`;

/** A task has no file of its own to look at: the one that it gives us tells. */
function scheduledTask(ours: string, run: Run): Startup {
  const call = (script: string, input: object = {}) =>
    run(
      POWERSHELL,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      asAscii(JSON.stringify(input)),
    );
  return {
    async install({ node, program, file }) {
      // A program of the terminal keeps a window open: this one starts another
      // without a window, then ends.
      const words = [program, "autostart", "start", file];
      const given = {
        command: node,
        arguments: words.map(asTaskWord).join(" "),
      };
      const result = await call(INSTALL_TASK, given);
      if (!result) throw new Problem("autostartMissing");
      accept("Register-ScheduledTask", result);
    },
    async owner() {
      const result = await call(OWNER_OF_TASK, { file: asTaskWord(ours) });
      if (result?.code !== 0) return null;
      const said = result.stdout.trim();
      return said === "ours" || said === "none" ? said : "other";
    },
    async uninstall() {
      const result = await call(UNINSTALL_TASK);
      if (typeof result?.code !== "number") return false;
      accept("Unregister-ScheduledTask", result);
      return true;
    },
    forget() {},
  };
}

/** No quote can be in a path of Windows. */
function asTaskWord(word: string): string {
  return `"${word}"`;
}

/** PowerShell reads its input with the letters of an older time. */
function asAscii(json: string): string {
  return json.replace(
    /[^ -~]/g,
    (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function write(path: string, text: string): void {
  try {
    createPrivately(path, () => writeFileSync(path, text));
  } catch (error) {
    throw fileProblem(error, path);
  }
}

function accept(program: string, result: Result | null): void {
  if (result?.code !== 0) refuse(program, result);
}

/** Never what it wrote: only its name and its exit code. */
function refuse(program: string, result: Result | null): never {
  throw new Problem("autostartRefused", `${program} ${result?.code ?? ""}`);
}
