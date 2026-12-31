import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { cli } from "./agent.ts";
import {
  assertNothingLeft,
  begin,
  off,
  on,
  onLinux,
  ready,
  status,
} from "./autostart-home.ts";
import { count, home } from "./reminder-home.ts";

const WARNING = /npm can empty at any time/;

test(
  "run by npx, it warns that its path may go, and says when it is gone",
  onLinux,
  async () => {
    const cache = join(home.folder, "_npx");
    const program = join(cache, "0a1b/node_modules/.bin/moodle-agent-mcp");
    mkdirSync(dirname(program), { recursive: true });
    symlinkSync(cli, program);
    await ready();
    const connect = begin(["connect"], program);
    assert.equal(await connect.code, 0, connect.said);
    const start = begin(["autostart", "on"], program);
    assert.equal(await start.code, 0, start.said);
    for (const [{ said }, next] of [
      [connect, "claude mcp add"],
      [start, "Starting the reminders"],
    ] as const) {
      assert.match(said, WARNING);
      assert.equal(count(said, "npm can empty"), 1);
      assert.ok(said.search(WARNING) < said.indexOf(next), said);
    }
    assert.match(start.said, /Done: reminders leave/);

    // npm empties it.
    rmSync(cache, { recursive: true });
    const said = await status();
    assert.match(said, /Automatic start: broken/);
    assert.ok(said.includes(program), said);
    // From a folder that is kept: no warning, and repaired.
    assert.doesNotMatch(await home.run(["connect"]), WARNING);
    const repaired = await on();
    assert.match(repaired, /Done: reminders leave/);
    assert.doesNotMatch(repaired, WARNING);
    assert.match(await status(), /on, and running/);
    await off();
    assertNothingLeft();
  },
);
