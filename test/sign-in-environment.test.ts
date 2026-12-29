import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { dataOf, desktop, trial } from "./desktop.ts";
import { onRealSystem } from "./system.ts";

const execute = promisify(execFile);
const program = fileURLToPath(new URL("sign-in-alone.ts", import.meta.url));

/**
 * Which folders of the user a browser cannot do without. Each trial changes
 * one thing, and the first one nothing: it must always succeed.
 */
const REPLACED: string[][] = [
  [],
  ["USERPROFILE"],
  ["APPDATA"],
  ["LOCALAPPDATA"],
  ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOME"],
];

test("a browser opens when these folders are replaced", {
  ...onRealSystem,
  concurrency: 2,
}, async (t) => {
  await Promise.all(
    REPLACED.map((names) =>
      t.test(
        names.join(", ") || "none",
        {
          // The answer is not known yet: the browser of Windows said nothing
          // with all of them replaced. The failure is shown either way.
          todo:
            process.platform === "win32" &&
            names.length > 0 &&
            "tells what the browser of Windows needs",
        },
        (t) =>
          trial(t, async (moodle, home) => {
            const { stdout } = await execute(
              process.execPath,
              [program, moodle.url, dataOf(home)],
              { env: desktop(home, names) },
            ).catch((error) => error);
            t.diagnostic(`${t.name}: ${stdout.trim().replace(/\s*\n/g, ", ")}`);
            assert.match(stdout, /1 session kept/);
          }),
      ),
    ),
  );
});
