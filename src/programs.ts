import { readdirSync, readFileSync } from "node:fs";
import {
  moduleOfWindows,
  POWERSHELL,
  type Run,
  runProgram,
} from "./keychain.ts";

/**
 * What is written passes through the letters of an older time, where an accent
 * can become another letter, or two: a `?` stays what it is.
 */
export const LIST = `${moduleOfWindows("CimCmdlets")}
$ErrorActionPreference = 'Stop'
Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate, CommandLine | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().Ticks }) $($_.CommandLine -replace '\\s', ' ' -creplace '[^ -~]', '?')" }`;

/**
 * What macOS uses. In the language that our other programs are given, it writes
 * other letters in the place of an accent: no path with one would be found.
 */
const ps = (run: Run, args: string[], timeoutMs?: number) =>
  run(
    "/usr/bin/env",
    ["LC_ALL=en_US.UTF-8", "/bin/ps", ...args],
    "",
    timeoutMs,
  );

/** A program that is running, as the list shows it. */
export interface Program {
  pid: number;
  /**
   * The one that started it, or the one that took it over since. On Windows, its
   * number stays there once it has ended, and can then be that of another one.
   */
  parent: number;
  /** When it started. Only Windows tells it. */
  startedAt: string;
  /** Its path and its arguments. Linux has a `\0` between them. */
  command: string;
}

/**
 * Every program that is running, one on each line: its number, that of the one
 * that started it, then its path and its arguments. Null when the system does
 * not tell. It takes seconds on Windows: ask once for several names.
 */
export async function listPrograms(
  platform: NodeJS.Platform = process.platform,
  run: Run = runProgram,
  timeoutMs?: number,
): Promise<string | null> {
  try {
    if (platform === "linux") return listProc() || null;
    const list = await (platform === "win32"
      ? run(POWERSHELL, powershell(LIST), "", timeoutMs)
      : ps(run, ["-Aww", "-o", "pid=,ppid=,command="], timeoutMs));
    return list?.code === 0 && list.stdout.trim() ? list.stdout : null;
  } catch {
    return null;
  }
}

/**
 * Whether one of these programs has this name in its arguments, as all those of
 * a browser have that of its profile. When the system did not tell, the answer
 * is yes: what a program may still use must not be called erased.
 */
export function isInUse(name: string, programs: string | null): boolean {
  return programs === null || programs.includes(name);
}

/** Those whose arguments hold this name: all of them when it is empty. */
export function programsWith(name: string, programs: string): Program[] {
  return programs.split(/\r?\n/).flatMap((line) => {
    const [, pid, parent, startedAt = "", command = ""] =
      /^ *(\d+) +(\d+) (?:(\d+) )?(.*)$/.exec(line) ?? [];
    return pid && command.includes(name)
      ? [{ pid: Number(pid), parent: Number(parent), startedAt, command }]
      : [];
  });
}

/** Older than this, what a system said of a number may be over. */
const FRESH_MS = 1_000;

/**
 * Stops these programs by force. The system gives the number of one that has
 * ended to another: each is looked at again just before, and left alone unless
 * it is still the same.
 */
export async function stopPrograms(
  programs: Program[],
  platform: NodeJS.Platform = process.platform,
  run: Run = runProgram,
  timeoutMs = 30_000,
): Promise<void> {
  if (programs.length === 0) return;
  // For all of them: a system that does not answer must not take it each time.
  const limit = Date.now() + timeoutMs;
  if (platform === "win32") {
    await run(POWERSHELL, powershell(stopScript(programs)), "", timeoutMs);
    return;
  }
  for (const { pid, command } of programs) {
    const asked = Date.now();
    if (asked >= limit) return;
    const now =
      platform === "linux"
        ? commandOf(pid)
        : await ps(
            run,
            ["-ww", "-o", "command=", "-p", `${pid}`],
            limit - asked,
          ).then((answer) => answer?.stdout);
    // macOS gives its numbers in turn: it takes far longer to come back to one.
    const isSame = now?.trimEnd() === command.trimEnd();
    if (!isSame || Date.now() - asked > FRESH_MS) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // It ended meanwhile.
    }
  }
}

/**
 * Windows gives a number again at once, but not while somebody holds the program
 * that had it: hold it, look at when it started, then stop it. The list can
 * round that time, so one second is allowed: the browser had ended for far longer
 * when the list was made, and a new program can only have started after it. Only
 * numbers go into this script.
 */
function stopScript(programs: Program[]): string {
  const given = programs.map(
    ({ pid, startedAt }) => `'${pid}:${Number(startedAt) ? startedAt : 0}'`,
  );
  return `foreach ($one in ${given.join(", ")}) {
  $id, $ticks = $one -split ':'
  try {
    $program = [Diagnostics.Process]::GetProcessById([int]$id)
    $null = $program.Handle
    if ([Math]::Abs($program.StartTime.ToUniversalTime().Ticks - [long]$ticks) -lt 10000000) { $program.Kill() }
  } catch { }
}`;
}

function powershell(script: string): string[] {
  return ["-NoProfile", "-NonInteractive", "-Command", script];
}

/** Every Linux has it, even without `ps`. */
function listProc(): string {
  return readdirSync("/proc")
    .filter((pid) => /^\d+$/.test(pid))
    .flatMap((pid) => {
      const command = commandOf(Number(pid));
      return command ? [`${pid} ${parentOf(pid)} ${command}`] : [];
    })
    .join("\n");
}

/** Zero when the system does not tell. The name before it can hold anything. */
function parentOf(pid: string): number {
  try {
    const state = readFileSync(`/proc/${pid}/stat`, "utf8");
    const [, parent] = /.*\) \S (\d+) /s.exec(state) ?? [];
    return Number(parent ?? 0);
  } catch {
    return 0;
  }
}

/** Empty when it has ended. A program of the system itself has none. */
export function commandOf(pid: number): string {
  try {
    const command = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    // The end of each argument tells an option from a text that looks like one.
    return command.replace(/\s/g, " ").replace(/\0+$/, "").trim();
  } catch {
    return "";
  }
}
