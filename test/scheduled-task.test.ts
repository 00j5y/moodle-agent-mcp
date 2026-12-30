import assert from "node:assert/strict";
import { test } from "node:test";
import { turnOff } from "../src/autostart.ts";
import { writeAutostart } from "../src/autostart-files.ts";
import type { Run } from "../src/keychain.ts";
import { messagesFor } from "../src/messages.ts";
import { readPaths } from "../src/settings.ts";
import { systemStartup } from "../src/startup.ts";
import { Home } from "./agent.ts";
import { anyPowershell, withPowershell } from "./system.ts";

/**
 * Put before our scripts: a computer with this task alone, or without any. The
 * tasks of the true one are never read. No command is searched for: only the
 * modules that a script names are there.
 */
const fakeTasks = (given: string | null) => `
$PSModuleAutoLoadingPreference = 'None'
function Import-Module {
  param($Name, $ErrorAction)
  if ($Name -ne "$PSHOME\\Modules\\ScheduledTasks") {
    return Microsoft.PowerShell.Core\\Import-Module $Name -Global
  }
  function global:Get-ScheduledTask {
    param($TaskPath, $TaskName)
    if ("$TaskPath$TaskName" -ne '\\moodle-agent-mcp') { throw 'not ours' }
    ${
      given === null
        ? "Write-Error 'No such task' -Category ObjectNotFound -ErrorAction Stop"
        : `@{ Actions = @{ Arguments = '${given.replaceAll("'", "''")}' } }`
    }
  }
  function global:Unregister-ScheduledTask { 'removed' }
}
`;

const task = (file: string) =>
  `"C:\\l'appli\\cli.js" autostart start "${file}"`;

for (const [what, given, expected] of [
  ["ours", (file: string) => task(file), ["ours", "removed"]],
  [
    "ours in other letters",
    (file: string) => task(file.toUpperCase()),
    ["ours", "removed"],
  ],
  ["of another folder", () => task("C:\\other\\autostart.json"), ["other"]],
  [
    "of a folder that ends like ours",
    (file: string) => task(`C:\\other${file}`),
    ["other"],
  ],
  ["not there", () => null, ["none"]],
] as const) {
  const isKept = !(expected as readonly string[]).includes("removed");
  test(
    `on Windows, a task that is ${what} is ${isKept ? "left" : "removed"}`,
    withPowershell,
    async (t) => {
      const home = new Home();
      t.after(() => home.remove());
      const paths = readPaths(home.env);
      const file = paths.autostartFile;
      const answers: string[] = [];
      const run: Run = async (_, args, input) => {
        const script = `${fakeTasks(given(file))}${args.at(-1)}`;
        const { stdout } = await anyPowershell(script, home.env, input);
        answers.push(stdout.trim());
        return { code: 0, stdout, stderr: "" };
      };
      // Our file proves nothing: another installation may have come since.
      writeAutostart(file, { id: "1", node: "", program: "", env: {} });
      const messages = messagesFor("en", (name) => name);
      const context = { messages, paths, say: () => {} };
      const stop = await turnOff(context, systemStartup(paths, "win32", run));
      assert.deepEqual(answers, expected);
      assert.equal(stop, expected[0] === "other" ? "other" : "done");
      assert.equal(home.file("autostart.json"), "");
    },
  );
}
