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
Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate, ThreadCount, CommandLine | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(if ($_.CreationDate) { '{0}/{1}' -f $_.CreationDate.ToUniversalTime().Ticks, $_.ThreadCount }) $($_.CommandLine -replace '\\s', ' ' -creplace '[^ -~]', '?')" }`;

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
  /** What it still has to run. Only Windows tells it. */
  threads?: number;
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
 * is yes: what a program may still use must not be called erased. Those that
 * are `over` do not count, as long as each is still the same one.
 */
export function isInUse(
  name: string,
  programs: string | null,
  over: Program[] = [],
): boolean {
  if (programs === null) return true;
  return programs
    .split(/\r?\n/)
    .filter((line) => line.includes(name))
    .some((line) => !programsWith(name, line).some((one) => isIn(over, one)));
}

/** Whether it is one of them: the same number, and the same start. */
export function isIn(programs: Program[], { pid, startedAt }: Program) {
  return programs.some(
    (one) =>
      one.pid === pid && Number(startedAt) > 0 && one.startedAt === startedAt,
  );
}

/** From where Windows counts to where `Date.now()` does. */
const WINDOWS_EPOCH_MS = 62_135_596_800_000;

/**
 * Whether it certainly started before this time. The list can round its start:
 * less than one second does not tell. Never when the system does not say it.
 */
export function isOlder({ startedAt }: Program, time: number): boolean {
  // Too long for a number, that would round it.
  const ms = Number(BigInt(startedAt || 0) / 10_000n);
  return ms > 0 && ms - WINDOWS_EPOCH_MS + 1_000 < time;
}

/** Those whose arguments hold this name: all of them when it is empty. */
export function programsWith(name: string, programs: string): Program[] {
  return programs.split(/\r?\n/).flatMap((line) => {
    const [, pid, parent, startedAt = "", threads, command = ""] =
      /^ *(\d+) +(\d+) (?:(\d+)(?:\/(\d*))? )?(.*)$/.exec(line) ?? [];
    if (!pid || !command.includes(name)) return [];
    const program = { pid: Number(pid), parent: Number(parent), startedAt };
    return threads
      ? [{ ...program, threads: Number(threads), command }]
      : [{ ...program, command }];
  });
}

/** Older than this, what a system said of a number may be over. */
const FRESH_MS = 1_000;
/** What a program that was stopped has to end, before the list is made. */
const ENDING_MS = 3_000;

/** What came of stopping a program. */
export interface Stop {
  pid: number;
  /**
   * `ending`: it was already told to, and has not finished. `another`: its
   * number is now that of another one. `unsure`: the system did not tell.
   */
  outcome: "stopped" | "ending" | "over" | "another" | "refused" | "unsure";
  /** What the system answered, when it is not a yes. */
  code: string;
  /**
   * `absent`: no program has this number. `decided`: the system has set its exit
   * code, but still holds it. `complete`: it has let it go.
   */
  end: "absent" | "decided" | "complete" | "unknown";
  /** When it was seen to end. Null when it was not, or was not waited for. */
  endedMs: number | null;
}

export interface Stops {
  stops: Stop[];
  /** Every program that is left, as `listPrograms`. Only Windows tells it. */
  programs: string | null;
}

/**
 * Stops these programs by force. The system gives the number of one that has
 * ended to another: each is looked at again just before, and left alone unless
 * it is still the same.
 *
 * Starting PowerShell can take seconds, and a program that is stopped does not
 * end at once: on Windows, a single one stops them, waits a moment for their end,
 * then lists what is left.
 */
export async function stopPrograms(
  programs: Program[],
  platform: NodeJS.Platform = process.platform,
  run: Run = runProgram,
  timeoutMs = 30_000,
): Promise<Stops> {
  if (programs.length === 0) return { stops: [], programs: null };
  // For all of them: a system that does not answer must not take it each time.
  const limit = Date.now() + timeoutMs;
  if (platform === "win32") {
    const script = `${stopScript(programs, Math.min(timeoutMs / 2, ENDING_MS))}\n${LIST}`;
    const answer = await run(POWERSHELL, powershell(script), "", timeoutMs);
    const lines = (answer?.stdout ?? "").split(/\r?\n/);
    const isStop = (line: string) => line.startsWith("stop ");
    const left = lines.filter((line) => !isStop(line)).join("\n");
    return {
      stops: lines.filter(isStop).map(stopIn),
      programs: answer?.code === 0 && left.trim() ? left : null,
    };
  }
  const stops: Stop[] = [];
  for (const { pid, command } of programs) {
    const tell = (outcome: Stop["outcome"], code = "") =>
      stops.push({
        pid,
        outcome,
        code,
        end: outcome === "over" ? "absent" : "unknown",
        endedMs: null,
      });
    const asked = Date.now();
    if (asked >= limit) {
      tell("unsure");
      continue;
    }
    const now =
      platform === "linux"
        ? commandOf(pid)
        : await ps(
            run,
            ["-ww", "-o", "command=", "-p", `${pid}`],
            limit - asked,
          ).then((answer) => answer?.stdout);
    // macOS gives its numbers in turn: it takes far longer to come back to one.
    if (now === undefined || Date.now() - asked > FRESH_MS) tell("unsure");
    else if (!now.trim()) tell("over");
    else if (now.trimEnd() !== command.trimEnd()) tell("another");
    else {
      try {
        process.kill(pid, "SIGKILL");
        tell("stopped");
      } catch (error) {
        const { code = "" } = error as NodeJS.ErrnoException;
        // It ended meanwhile.
        if (code === "ESRCH") tell("over");
        else tell("refused", code);
      }
    }
  }
  return { stops, programs: null };
}

/**
 * Windows gives a number again at once, but not while somebody holds the program
 * that had it: hold it, look at when it started, then stop it. The list can
 * round that time, so one second is allowed: the browser had ended for far longer
 * when the list was made, and a new program can only have started after it. Only
 * numbers go into this script.
 *
 * PowerShell hides the failure of a property, not that of its `get_`: one that
 * cannot be held is left alone. One that is held can be stopped: when Windows
 * refuses all the same (5), it is already ending. Each is let go before the list.
 *
 * Windows can take long to let go of a program once its exit code is set, and
 * .NET then says that it has exited: neither held nor stopped. Only a method that
 * it keeps for itself holds such a one. Without it, nothing is known of its end.
 * It is told to stop all the same: Microsoft does not say clearly enough that a
 * program that ends by itself runs nothing once its exit code is set, but does
 * for one that is stopped.
 */
export function stopScript(programs: Program[], waitMs: number): string {
  const given = programs.map(
    ({ pid, startedAt }) => `'${pid}:${Number(startedAt) ? startedAt : 0}'`,
  );
  return `$clock = [Diagnostics.Stopwatch]::StartNew()
$holding = [Diagnostics.Process].GetMethod('GetProcessHandle', [Reflection.BindingFlags]'Instance, NonPublic', $null, [type[]]([int], [bool]), $null)
$all = @(foreach ($one in ${given.join(", ")}) {
  $id, $ticks = $one -split ':'
  $told = @{ Id = $id; Outcome = 'over'; End = 'absent'; Code = ''; Program = $null; Held = $null }
  $isHeld = $false
  try {
    $told.Program = $program = [Diagnostics.Process]::GetProcessById([int]$id)
    $told.End = 'unknown'
    try { $null = $program.get_Handle() } catch {
      if ($_.Exception.GetBaseException() -isnot [InvalidOperationException]) { throw }
      $told.Held = $holding.Invoke($program, @(0x1F0FFF, $false))
    }
    $isHeld = $true
    if ($told.Held -and $told.Held.IsInvalid) {
      $told.End = 'absent'
    } elseif ([Math]::Abs($program.get_StartTime().ToUniversalTime().Ticks - [long]$ticks) -lt 10000000) {
      $program.Kill()
      $told.Outcome = 'stopped'
    } else { $told.Outcome = 'another' }
  } catch {
    $why = $_.Exception.GetBaseException()
    if ($why -is [ComponentModel.Win32Exception]) {
      $told.Code = $why.NativeErrorCode
      $told.Outcome = if ($isHeld -and $told.Code -eq 5) { 'ending' } else { 'refused' }
    } elseif ($isHeld -and $why -is [InvalidOperationException]) {
      $told.End = 'complete'
    } elseif ($why -isnot [ArgumentException] -or $told.End -ne 'absent') {
      $told.Code = $why.HResult
      $told.Outcome = 'refused'
    }
  }
  $told
})
foreach ($told in $all) {
  $ended = ''
  if ($told.Outcome -in 'stopped', 'ending') {
    try {
      $left = [Math]::Max(${Math.round(waitMs)} - $clock.ElapsedMilliseconds, 0)
      if ($told.Program.WaitForExit([int]$left)) {
        $told.End = 'complete'
        $ended = $clock.ElapsedMilliseconds
      } elseif ($told.Program.get_HasExited()) { $told.End = 'decided' }
    } catch { }
  }
  if ($told.Held) { $told.Held.Dispose() }
  if ($told.Program) { $told.Program.Dispose() }
  "stop $($told.Id) $($told.Outcome) code=$($told.Code) ended=$ended end=$($told.End)"
}`;
}

/** What the script says of one program. */
function stopIn(line: string): Stop {
  const [, pid, outcome, code = "", ended, end] =
    /^stop (\d+) (\w+) code=(-?\d*) ended=(\d*) end=(absent|decided|complete|unknown)$/.exec(
      line,
    ) ?? [];
  return {
    pid: Number(pid),
    outcome: (outcome ?? "unsure") as Stop["outcome"],
    code,
    end: (end ?? "unknown") as Stop["end"],
    endedMs: ended ? Number(ended) : null,
  };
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
