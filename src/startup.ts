import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { POWERSHELL, type Result, type Run, runProgram } from "./keychain.ts";
import { createPrivately, fileProblem } from "./private-file.ts";
import { Problem } from "./problem.ts";
import { homeFolder, type Paths } from "./settings.ts";

const NAME = "moodle-agent-mcp";
const LABEL = `io.github.00j5y.${NAME}`;
/** How long macOS takes to forget a program that it stops. */
const FORGET_MS = 20_000;

/** What the system starts: `node program autostart run file`. */
export interface Started {
  node: string;
  program: string;
  file: string;
}

/**
 * What starts a program when this user logs in to the computer. It never needs
 * the rights of an administrator, and never sees a secret.
 */
export interface Startup {
  /** Starts it now too. */
  install(started: Started): Promise<void>;
  /** Stops it too, where the system can. Does nothing when it is not there. */
  uninstall(): Promise<void>;
}

export function systemStartup(
  { folder }: Paths,
  platform: NodeJS.Platform = process.platform,
  run: Run = runProgram,
): Startup {
  if (platform === "darwin") return launchAgent(run);
  if (platform === "win32") return scheduledTask(run);
  return systemdService(join(folder, `${NAME}.service`), run);
}

/** A service of this user alone, in our folder: systemd only links to it. */
function systemdService(unit: string, run: Run): Startup {
  const systemctl = (...args: string[]) =>
    run("systemctl", ["--user", ...args]);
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
    async uninstall() {
      const service = `${NAME}.service`;
      const result = await systemctl("disable", "--now", service);
      if (result?.code !== 0) {
        const { stdout = "" } = (await systemctl("is-enabled", service)) ?? {};
        if (!/^(not-found)?$/.test(stdout.trim())) {
          accept("systemctl", result);
        }
      }
      rmSync(unit, { force: true });
      await systemctl("daemon-reload");
      await systemctl("reset-failed", service);
    },
  };
}

/** `%` has a meaning of its own there. */
function asUnitWord(word: string): string {
  return JSON.stringify(word).replaceAll("%", "%%");
}

function launchAgent(run: Run): Startup {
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
${words.map((word) => `    <string>${asXml(word)}</string>`).join("\n")}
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
    async uninstall() {
      const result = await launchctl("bootout", service);
      const deadline = Date.now() + FORGET_MS;
      while ((await launchctl("print", service))?.code === 0) {
        if (Date.now() > deadline) return refuse("launchctl", result);
        await sleep(200);
      }
      rmSync(plist, { force: true });
    },
  };
}

function asXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** What it needs comes from standard input: nothing to escape in the script. */
const INSTALL_TASK = `$ErrorActionPreference = 'Stop'
$given = [Console]::In.ReadToEnd() | ConvertFrom-Json
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $given.command -Argument $given.arguments
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName '${NAME}' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName '${NAME}'`;
const UNINSTALL_TASK = `$ErrorActionPreference = 'Stop'
if (Get-ScheduledTask -TaskName '${NAME}' -ErrorAction SilentlyContinue) {
  Unregister-ScheduledTask -TaskName '${NAME}' -Confirm:$false
}`;

function scheduledTask(run: Run): Startup {
  async function call(script: string, input = "") {
    const args = ["-NoProfile", "-NonInteractive", "-Command", script];
    const result = await run(POWERSHELL, args, input);
    if (!result) throw new Problem("autostartMissing");
    accept("Register-ScheduledTask", result);
  }
  return {
    async install({ node, program, file }) {
      // A program of the terminal keeps a window open: this one starts another
      // without a window, then ends.
      const words = [program, "autostart", "start", file];
      const given = {
        command: node,
        arguments: words.map((word) => `"${word}"`).join(" "),
      };
      await call(INSTALL_TASK, asAscii(JSON.stringify(given)));
    },
    uninstall: () => call(UNINSTALL_TASK),
  };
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
