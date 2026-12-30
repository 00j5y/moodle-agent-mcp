import { readdirSync, readFileSync } from "node:fs";
import { POWERSHELL, type Run, runProgram } from "./keychain.ts";

/** The module is named, as in the script of the keychain, not searched for. */
export const LIST = `Import-Module "$PSHOME\\Modules\\CimCmdlets" -ErrorAction SilentlyContinue
$ErrorActionPreference = 'Stop'
Get-CimInstance Win32_Process -Property CommandLine | ForEach-Object CommandLine`;

/**
 * The arguments of every program that is running, in one text. Null when the
 * system does not tell. It takes seconds on Windows: ask once for several names.
 */
export async function listPrograms(
  platform: NodeJS.Platform = process.platform,
  run: Run = runProgram,
): Promise<string | null> {
  try {
    if (platform === "linux") return listProc() || null;
    const list = await (platform === "win32"
      ? run(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", LIST])
      : run("/bin/ps", ["-Aww", "-o", "command="]));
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

/** Every Linux has it, even without `ps`. */
function listProc(): string {
  return readdirSync("/proc")
    .filter((pid) => /^\d+$/.test(pid))
    .map((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8");
      } catch {
        return ""; // It ended meanwhile.
      }
    })
    .join("\n")
    .trim();
}
