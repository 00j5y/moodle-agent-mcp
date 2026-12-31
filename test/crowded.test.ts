import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { Home } from "./agent.ts";
import { terminal } from "./desktop.ts";

/** Few enough to use them all at once. */
const MAX_FILES = 128;

test("without a free file descriptor, a start fails alone and the next one works", (t) => {
  const home = new Home();
  t.after(() => home.remove());
  const program = [join(import.meta.dirname, "crowded.ts"), home.folder];
  const env = {
    ...terminal(home),
    MOODLE_AGENT_BROWSER: process.execPath,
    DISPLAY: ":0",
  };
  const { status, stdout, stderr } =
    process.platform === "win32"
      ? spawnSync(process.execPath, program, { env, encoding: "utf8" })
      : spawnSync(
          "/bin/sh",
          [
            "-c",
            `ulimit -n ${MAX_FILES} && exec "$0" "$@"`,
            process.execPath,
            ...program,
          ],
          { env, encoding: "utf8" },
        );
  assert.equal(status, 0, stderr);
  const refused = "Error: cannotStart: EMFILE";
  const none = { read: refused, run: refused };
  const both = {
    read: { pages: ["Bonjour"], numbered: false, total: 1, isCut: false },
    run: { code: 0, stdout: "42\n", stderr: "" },
  };
  const said = JSON.parse(stdout);
  // Between the two, it depends on what the system needs.
  const { store } = said.pop();
  const isLimited = process.platform !== "win32";
  assert.equal(store[0], isLimited ? "tooManyFiles" : "written");
  assert.equal(store.at(-1), "written");
  for (const result of store) assert.match(result, /^(tooManyFiles|written)$/);
  assert.deepEqual(said, [
    none,
    both,
    none,
    both,
    { browser: "browserFailed", profiles: [] },
  ]);
});
