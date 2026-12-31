import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { moduleOfWindows } from "../src/keychain.ts";
import { LIST } from "../src/programs.ts";

const execute = promisify(execFile);
const ENDING_MS = 10_000;

/** For tests that need the browser and the keychain of this computer. */
export const onRealSystem = {
  skip:
    !process.env.MOODLE_AGENT_TEST_SYSTEM &&
    "uses the real browser and keychain: set MOODLE_AGENT_TEST_SYSTEM=1",
};

/** What a system shows to every program about another one. */
export interface Running {
  pid: number;
  /** The program that started it. */
  parent: number;
  arguments: string;
}

/** The programs whose arguments hold one of these texts, on every system. */
export async function running(...texts: string[]): Promise<Running[]> {
  return (await everything()).filter((program) =>
    texts.some((text) => program.arguments.includes(text)),
  );
}

/** The programs that this one has started and that have not ended. */
export async function startedBy(pid: number): Promise<Running[]> {
  return (await everything()).filter(({ parent }) => parent === pid);
}

function everything(): Promise<Running[]> {
  return process.platform === "win32" ? onWindows() : onUnix();
}

/** Without a language, `ps` writes other letters in the place of an accent. */
async function onUnix(): Promise<Running[]> {
  const LC_ALL = process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";
  const env = { ...process.env, LC_ALL };
  const list = await ask("ps", ["-Aww", "-o", "pid=,ppid=,command="], env);
  return list.split("\n").map((line) => {
    const [, pid, parent, given = ""] =
      /^\s*(\d+)\s+(\d+) (.*)$/.exec(line) ?? [];
    return { pid: Number(pid), parent: Number(parent), arguments: given };
  });
}

/**
 * What Windows PowerShell writes to a program has the letters of an older time,
 * and no accent could be found there: they are written as JSON can.
 */
export const PROGRAMS = `${["Microsoft.PowerShell.Utility", "CimCmdlets"].map(moduleOfWindows).join("\n")}
$list = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CommandLine | Select-Object ProcessId, ParentProcessId, CommandLine | ConvertTo-Json -Compress
[regex]::Replace($list, '[^ -~]', { param($one) '\\u{0:x4}' -f [int]$one.Value[0] })`;

async function onWindows(): Promise<Running[]> {
  return programsIn(await powershell(PROGRAMS));
}

export function programsIn(json: string): Running[] {
  const list: {
    ProcessId: number;
    ParentProcessId: number;
    CommandLine: string | null;
  }[] = JSON.parse(json);
  return list.map(({ ProcessId, ParentProcessId, CommandLine }) => ({
    pid: ProcessId,
    parent: ParentProcessId,
    arguments: CommandLine ?? "",
  }));
}

/** The titles of their windows: an error can be shown there. Windows only. */
export async function windowTitles(programs: Running[]): Promise<string[]> {
  if (process.platform !== "win32" || programs.length === 0) return [];
  const pids = programs.map(({ pid }) => pid).join(",");
  const titles = await powershell(
    `Get-Process -Id ${pids} -ErrorAction SilentlyContinue | ForEach-Object MainWindowTitle`,
  );
  return titles.split(/\r?\n/).filter((title) => title.trim());
}

export const POWERSHELL = join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32\\WindowsPowerShell\\v1.0\\powershell.exe",
);

const isWindows = process.platform === "win32";

/** For what every PowerShell can run, even that of another system. */
export const withPowershell = {
  skip:
    !isWindows &&
    !(process.env.PATH ?? "")
      .split(delimiter)
      .some((folder) => existsSync(join(folder, "pwsh"))) &&
    "needs PowerShell",
};

/** Runs it there, or in the one of Windows. Outside, it writes in this home. */
export function anyPowershell(
  script: string,
  home: NodeJS.ProcessEnv,
  input = "",
): Promise<{ stdout: string }> {
  const given = execute(
    isWindows ? POWERSHELL : "pwsh",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      windowsHide: true,
      env: isWindows
        ? process.env
        : {
            ...home,
            PATH: process.env.PATH,
            POWERSHELL_TELEMETRY_OPTOUT: "1",
            DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: "1",
          },
    },
  );
  given.child.stdin?.end(input);
  return given;
}

/**
 * How long PowerShell takes to start, then to start and do this, for a program
 * that has this environment: what is slow on a computer out of reach. Tells it
 * within `limitMs`, even when PowerShell never answers.
 */
export async function timesOfPowershell(
  env: NodeJS.ProcessEnv,
  what = "the list",
  script = LIST,
  limitMs = 100_000,
  program = POWERSHELL,
) {
  const over = Date.now() + limitMs;
  const time = async (script: string, timeout: number) => {
    const started = Date.now();
    const args = ["-NoProfile", "-NonInteractive", "-Command", script];
    const end = await execute(program, args, {
      env,
      // Zero would be no limit at all.
      timeout: Math.max(Math.round(timeout), 1_000),
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    }).then(
      () => "",
      ({ code, killed }) => (killed ? " (stopped)" : ` (failed: ${code})`),
    );
    return `${secondsSince(started)}${end}`;
  };
  // One after the other: together, each would slow the other down.
  const start = await time("exit 0", limitMs / 2);
  const all = await time(script, over - Date.now());
  return `PowerShell alone: ${start}, with ${what}: ${all}`;
}

export const secondsSince = (started: number) =>
  `${((Date.now() - started) / 1000).toFixed(1)} s`;

function powershell(script: string): Promise<string> {
  const args = ["-NoProfile", "-NonInteractive", "-Command", script];
  return ask(POWERSHELL, args);
}

async function ask(
  command: string,
  args: string[],
  env = process.env,
): Promise<string> {
  const options = { env, maxBuffer: 64 * 1024 * 1024, windowsHide: true };
  return (await execute(command, args, options)).stdout;
}

/**
 * Makes these programs stand still, as if they were stuck. They do not end when
 * they are asked to, only when they are stopped by force.
 */
export async function freeze(programs: Running[]): Promise<void> {
  if (process.platform !== "win32") {
    for (const { pid } of programs) process.kill(pid, "SIGSTOP");
    return;
  }
  const frozen = await powershell(freezeScript(programs));
  if (Number(frozen) === 0) throw new Error("none was left to freeze");
}

/**
 * Tells how many it froze. Some can have ended since they were listed: their
 * number leads to nothing (87), or to what is left of them (-1073741558). Asks
 * for the only right it needs (0x0800), not for all of them. A class named as
 * one of .NET, such as `System`, would hide it.
 */
export function freezeScript(programs: Running[]): string {
  return `$ErrorActionPreference = 'Stop'
Add-Type -Namespace Trial -Name Freezer -MemberDefinition '
[DllImport("kernel32.dll", SetLastError = true)]
static extern IntPtr OpenProcess(uint access, bool inherited, int id);
[DllImport("kernel32.dll")]
static extern bool CloseHandle(IntPtr process);
[DllImport("ntdll.dll")]
static extern int NtSuspendProcess(IntPtr process);
public static int Freeze(int id) {
  IntPtr process = OpenProcess(0x0800, false, id);
  if (process == IntPtr.Zero) return Marshal.GetLastWin32Error();
  try { return NtSuspendProcess(process); }
  finally { CloseHandle(process); }
}'
$frozen = 0
foreach ($id in ${programs.map(({ pid }) => pid).join(", ")}) {
  $result = [Trial.Freezer]::Freeze($id)
  if ($result -eq 0) { $frozen += 1 }
  elseif ($result -notin 87, -1073741558) { throw "not frozen: $result" }
}
$frozen`;
}

/** Stops the programs whose arguments hold one of these, and sees them end. */
export async function endAll(...texts: string[]): Promise<void> {
  const stopThem = async () => {
    const programs = await running(...texts);
    for (const { pid } of programs) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It ended meanwhile.
      }
    }
    return programs;
  };
  await untilOver(stopThem, "the end of the programs", ENDING_MS);
}

/**
 * Waits until none of these programs is listed. Windows can show one for longer
 * than that after its end: past the limit, only those that it has not said to be
 * over are a failure.
 */
export async function untilOver(
  list: () => Promise<Running[]>,
  what: string,
  limitMs?: number,
): Promise<void> {
  try {
    await until(async () => (await list()).length === 0, what, limitMs);
  } catch (error) {
    if ((await active(await list())).length > 0) throw error;
  }
}

/**
 * Those of these programs that Windows has not said to be over. It can list one
 * long after it was stopped, frozen or not: only its exit code tells. At the
 * least doubt, a program is active. Elsewhere, all those that are listed are.
 */
export async function active(programs: Running[]): Promise<Running[]> {
  if (!isWindows || programs.length === 0) return programs;
  return activeIn(programs, await powershell(statesScript(programs)));
}

/** From what Windows says of each: its exit code, or why it gives none. */
export function activeIn(programs: Running[], states: string): Running[] {
  const lines = states.split(/\r?\n/);
  return programs.filter(({ pid }) => {
    const isOver = (line: string) => {
      const [, code] = new RegExp(`^${pid} exit (\\d+)$`).exec(line) ?? [];
      // 259 is that of a program that is running.
      return line === `${pid} absent` || (code !== undefined && code !== "259");
    };
    return !lines.some(isOver);
  });
}

/** Asks for the only right it needs (0x1000). A number of nobody gives 87. */
export function statesScript(programs: Running[]): string {
  return `$ErrorActionPreference = 'Stop'
Add-Type -Namespace Trial -Name Watcher -MemberDefinition '
[DllImport("kernel32.dll", SetLastError = true)]
static extern IntPtr OpenProcess(uint access, bool inherited, int id);
[DllImport("kernel32.dll", SetLastError = true)]
static extern bool GetExitCodeProcess(IntPtr process, out uint code);
[DllImport("kernel32.dll")]
static extern bool CloseHandle(IntPtr process);
public static string State(int id) {
  IntPtr process = OpenProcess(0x1000, false, id);
  int error = Marshal.GetLastWin32Error();
  if (process == IntPtr.Zero) return error == 87 ? "absent" : "refused " + error;
  try {
    uint code;
    return GetExitCodeProcess(process, out code) ? "exit " + code : "refused";
  } finally { CloseHandle(process); }
}'
foreach ($id in ${programs.map(({ pid }) => pid).join(", ")}) {
  "$id $([Trial.Watcher]::State($id))"
}`;
}

/** Waits for something that must happen. */
export async function until(
  condition: () => boolean | Promise<boolean>,
  what: string,
  limitMs = 30_000,
): Promise<void> {
  const started = Date.now();
  while (!(await condition())) {
    if (Date.now() - started > limitMs) {
      throw new Error(`still waiting after ${limitMs / 1000} s: ${what}`);
    }
    await sleep(100);
  }
}

/**
 * Cleans up whatever happens, each step even when another one fails: a server
 * left open would keep the tests from ending. The first failure is the one to
 * tell: those that come after it are only reported.
 */
export async function withCleanup<T>(
  run: () => Promise<T>,
  cleanUp: (() => unknown)[],
  report: (text: string) => void,
): Promise<T> {
  const [result] = await Promise.allSettled([run()]);
  const failures = result.status === "rejected" ? [result.reason] : [];
  for (const step of cleanUp) {
    try {
      await step();
    } catch (error) {
      if (failures.length > 0) report(`then, cleaning up: ${error}`);
      failures.push(error);
    }
  }
  if (result.status === "rejected" || failures.length > 0) throw failures[0];
  return result.value;
}

/** Whether a program waits for connections on the network. Linux only. */
export function isListening(pid: number): boolean {
  const waiting = ["tcp", "tcp6"].flatMap((file) =>
    readFileSync(`/proc/${pid}/net/${file}`, "utf8")
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter(([, , , state]) => state === "0A")
      .map((fields) => `socket:[${fields[9]}]`),
  );
  return readdirSync(`/proc/${pid}/fd`).some((name) => {
    try {
      return waiting.includes(readlinkSync(`/proc/${pid}/fd/${name}`));
    } catch {
      return false; // Closed meanwhile.
    }
  });
}
