import { readdirSync, readFileSync } from "node:fs";
import { POWERSHELL, type Run, runProgram } from "./keychain.ts";

/** The module is named, as in the script of the keychain, not searched for. */
const LIST = `Import-Module "$PSHOME\\Modules\\CimCmdlets" -ErrorAction SilentlyContinue
$ErrorActionPreference = 'Stop'
Get-CimInstance Win32_Process -Property CommandLine | ForEach-Object CommandLine`;

/**
 * Whether a program that is running has this name in its arguments, as all
 * those of a browser have that of its profile. When the system does not tell,
 * the answer is yes: what a program may still use must not be called erased.
 */
export async function isInUse(
  name: string,
  platform: NodeJS.Platform = process.platform,
  run: Run = runProgram,
): Promise<boolean> {
  try {
    if (platform === "linux") return isInProc(name);
    const list = await (platform === "win32"
      ? run(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", LIST])
      : run("/bin/ps", ["-Aww", "-o", "command="]));
    return (
      list?.code !== 0 || !list.stdout.trim() || list.stdout.includes(name)
    );
  } catch {
    return true;
  }
}

/** Every Linux has it, even without `ps`. */
function isInProc(name: string): boolean {
  return readdirSync("/proc")
    .filter((pid) => /^\d+$/.test(pid))
    .some((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(name);
      } catch {
        return false; // It ended meanwhile.
      }
    });
}
