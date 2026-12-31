import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPrivately, fileProblem, keepPrivate } from "./private-file.ts";
import { Problem } from "./problem.ts";
import { environmentForOthers } from "./settings.ts";

const SERVICE = "moodle-agent-mcp";
/** Long enough to answer a system window that asks for a password. */
const TIMEOUT_MS = 50_000;

export const POWERSHELL = join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32\\WindowsPowerShell\\v1.0\\powershell.exe",
);

/**
 * Each script names the modules of its commands: otherwise PowerShell may read
 * all of them to find one, which takes half a minute on a computer with many.
 */
export const moduleOfWindows = (name: string) =>
  `Import-Module "$PSHOME\\Modules\\${name}" -ErrorAction SilentlyContinue`;

/** Where the key of the vault is kept, apart from the vault. */
export interface KeyPlace {
  /** Null when there is no key. */
  read(): Promise<string | null>;
  write(key: string): Promise<void>;
  erase(): Promise<void>;
}

export interface Result {
  /** Null when the program was stopped for taking too long. */
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Null when the program is not installed. */
export type Run = (
  command: string,
  args: string[],
  input?: string,
  timeoutMs?: number,
) => Promise<Result | null>;

/**
 * The keychain of the system, through its own tools. The key only goes through
 * standard input and output: other programs can read the arguments of a
 * process, so they never hold it.
 */
export function systemKeychain(
  account: string,
  platform: NodeJS.Platform = process.platform,
  run: Run = runProgram,
): KeyPlace {
  if (platform === "darwin") return macKeychain(account, run);
  if (platform === "win32") return windowsCredentials(account, run);
  return secretService(account, run);
}

function macKeychain(account: string, run: Run): KeyPlace {
  const security = "/usr/bin/security";
  const entry = ["-s", SERVICE, "-a", account];
  const NOT_FOUND = 44;

  async function expect(result: Result | null, accepted: number[]) {
    if (!result) throw new Problem("keychainMissing");
    if (result.code === null || !accepted.includes(result.code)) {
      throw new Problem("keychainRefused");
    }
    return result;
  }
  return {
    async read() {
      const found = await run(security, [
        "find-generic-password",
        ...entry,
        "-w",
      ]);
      const { code, stdout } = await expect(found, [0, NOT_FOUND]);
      return code === 0 ? stdout.trim() : null;
    },
    async write(key) {
      const command = ["add-generic-password", "-U", ...entry, "-w", key];
      // With "-i", the command itself comes from standard input.
      await expect(await run(security, ["-i"], `${command.join(" ")}\n`), [0]);
    },
    async erase() {
      const erased = await run(security, ["delete-generic-password", ...entry]);
      await expect(erased, [0, NOT_FOUND]);
    },
  };
}

function windowsCredentials(account: string, run: Run): KeyPlace {
  const NOT_FOUND = 44;

  async function call(action: string, input = ""): Promise<Result> {
    const script = `${CREDENTIALS_SCRIPT}\nexit ${action}`;
    const args = ["-NoProfile", "-NonInteractive", "-Command", script];
    const result = await run(POWERSHELL, args, input);
    if (!result) throw new Problem("keychainMissing");
    if (result.code !== 0 && result.code !== NOT_FOUND) {
      throw new Problem("keychainRefused");
    }
    return result;
  }
  const target = `'${SERVICE}/${account}'`;
  return {
    async read() {
      const { code, stdout } = await call(`[Vault.Entry]::Read(${target})`);
      return code === 0 ? stdout.trim() : null;
    },
    async write(key) {
      await call(`[Vault.Entry]::Write(${target})`, `${key}\n`);
    },
    async erase() {
      await call(`[Vault.Entry]::Erase(${target})`);
    },
  };
}

/**
 * Windows has no command that gives a secret back from its Credential Manager:
 * this calls the system functions. Kept to the C# that Windows ships with.
 */
export const CREDENTIALS_SCRIPT = `${moduleOfWindows("Microsoft.PowerShell.Utility")}
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Vault -Name Entry -MemberDefinition '
[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
struct Credential {
  public uint Flags; public uint Type; public string Target; public string Comment;
  public uint WrittenLow; public uint WrittenHigh; public uint Size; public IntPtr Secret;
  public uint Persist; public uint AttributeCount; public IntPtr Attributes;
  public string Alias; public string User;
}
[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
static extern bool CredWriteW(ref Credential credential, uint flags);
[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);
[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
static extern bool CredDeleteW(string target, uint type, uint flags);
[DllImport("advapi32.dll")]
static extern void CredFree(IntPtr credential);
const uint Generic = 1;
const uint ThisComputer = 2;
static int Result(bool done) {
  if (done) return 0;
  return Marshal.GetLastWin32Error() == 1168 ? 44 : 45;
}
public static int Write(string target) {
  string secret = Console.In.ReadLine();
  Credential entry = new Credential();
  entry.Type = Generic;
  entry.Persist = ThisComputer;
  entry.Target = target;
  entry.User = "${SERVICE}";
  entry.Size = (uint)(secret.Length * 2);
  entry.Secret = Marshal.StringToCoTaskMemUni(secret);
  try { return Result(CredWriteW(ref entry, 0)); }
  finally { Marshal.ZeroFreeCoTaskMemUnicode(entry.Secret); }
}
public static int Read(string target) {
  IntPtr found;
  int result = Result(CredReadW(target, Generic, 0, out found));
  if (result != 0) return result;
  try {
    Credential entry = (Credential)Marshal.PtrToStructure(found, typeof(Credential));
    Console.Out.Write(Marshal.PtrToStringUni(entry.Secret, (int)entry.Size / 2));
    return 0;
  } finally { CredFree(found); }
}
public static int Erase(string target) {
  return Result(CredDeleteW(target, Generic, 0));
}'`;

/** The keyring of a Linux desktop: GNOME Keyring, KWallet or another. */
function secretService(account: string, run: Run): KeyPlace {
  const entry = ["service", SERVICE, "account", account];

  async function call(args: string[], input?: string): Promise<Result> {
    const result = await run("secret-tool", args, input);
    if (!result) throw new Problem("keychainMissing");
    if (result.code === null) throw new Problem("keychainRefused");
    return result;
  }
  /** One exit code for everything: only a search tells failures apart. */
  async function isThere(): Promise<boolean> {
    const { stdout, stderr } = await call(["search", ...entry]);
    if (stdout.trim()) return true;
    if (stderr.trim()) throw new Problem("keychainMissing");
    return false;
  }
  return {
    async read() {
      const { code, stdout } = await call(["lookup", ...entry]);
      if (code === 0) return stdout.trim();
      if (await isThere()) throw new Problem("keychainRefused");
      return null;
    },
    async write(key) {
      const args = ["store", `--label=${SERVICE}`, ...entry];
      const { code, stderr } = await call(args, key);
      if (code === 0) return;
      const refused = /locked|dismissed|cancel/i.test(stderr);
      throw new Problem(refused ? "keychainRefused" : "keychainMissing");
    },
    async erase() {
      const { code } = await call(["clear", ...entry]);
      if (code !== 0 && (await isThere())) throw new Problem("keychainRefused");
    },
  };
}

/** For a computer without a keychain, when the user asks for it. */
export function keyFile(path: string): KeyPlace {
  function explained<T>(use: () => T): T {
    try {
      return use();
    } catch (error) {
      throw fileProblem(error, path);
    }
  }
  return {
    read: async () =>
      explained(() => {
        if (!existsSync(path)) return null;
        keepPrivate(path);
        return readFileSync(path, "utf8").trim();
      }),
    write: async (key) =>
      explained(() => {
        // Closed to others before it holds anything.
        createPrivately(path, () => writeFileSync(path, ""));
        keepPrivate(path);
        writeFileSync(path, key);
      }),
    erase: async () => explained(() => rmSync(path, { force: true })),
  };
}

/** Never waits longer than `timeoutMs`: a window may be left without answer. */
export function runProgram(
  command: string,
  args: string[],
  input = "",
  timeoutMs = TIMEOUT_MS,
): Promise<Result | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      // The messages of `secret-tool` are read above.
      env: { ...withSessionBus(environmentForOthers()), LC_ALL: "C" },
      stdio: "pipe",
      // With the `timeout` option, Node.js 22 waits for the whole of it when the
      // program is not installed.
      signal: AbortSignal.timeout(timeoutMs),
      killSignal: "SIGKILL",
      windowsHide: true,
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") resolve(null);
      else if (child.pid === undefined) {
        reject(new Problem("cannotStart", error.code));
      }
      // Stopped for taking too long: "close" follows.
      else if (error.code !== "ABORT_ERR") reject(error);
    });
    // Without a free file descriptor, it does not even have its streams.
    if (child.pid === undefined) return;
    const result: Result = { code: null, stdout: "", stderr: "" };
    child.stdout.setEncoding("utf8").on("data", (text) => {
      result.stdout += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text) => {
      result.stderr += text;
    });
    child.on("close", (code) => resolve({ ...result, code }));
    // A program that stops early does not read it: its exit code tells.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

/**
 * Agents start their servers with few variables. Without this one, the keyring
 * of a Linux desktop cannot be found.
 */
function withSessionBus(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (process.platform !== "linux" || env.DBUS_SESSION_BUS_ADDRESS) return env;
  const folder = env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`;
  const bus = join(folder, "bus");
  return existsSync(bus)
    ? { ...env, DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}` }
    : env;
}
