import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { environmentForOthers, readSettings } from "../src/settings.ts";

const chosen = resolve("chosen");

function dataFile(env: Record<string, string>): string {
  const link = "https://moodle.example.org/calendar/export_execute.php";
  return readSettings({ MOODLE_AGENT_CALENDAR_URL: link, ...env }).dataFile;
}

test("the data goes where each system keeps it", (t) => {
  const real = process.platform;
  const pretend = (value: string) =>
    Object.defineProperty(process, "platform", { value });
  t.after(() => pretend(real));
  const usual = {
    linux: join(homedir(), ".local", "share"),
    darwin: join(homedir(), "Library", "Application Support"),
    win32: join(homedir(), "AppData", "Local"),
  };
  const both = { XDG_DATA_HOME: chosen, LOCALAPPDATA: chosen };
  const asked = { linux: chosen, darwin: usual.darwin, win32: chosen };
  for (const system of ["linux", "darwin", "win32"] as const) {
    const end = ["moodle-agent-mcp", "calendar.db"];
    pretend(system);
    assert.equal(dataFile({}), join(usual[system], ...end));
    assert.equal(dataFile(both), join(asked[system], ...end));
  }
  // The standard says to ignore a relative folder.
  pretend("linux");
  assert.equal(dataFile({ XDG_DATA_HOME: "chosen" }), dataFile({}));
});

test("our settings, the link among them, are not for other programs", (t) => {
  const name = "MOODLE_AGENT_CALENDAR_URL";
  const before = process.env[name];
  t.after(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
  process.env[name] = "https://moodle.example.org/export.php";
  const names = Object.keys(environmentForOthers());
  assert.ok(names.length > 0);
  assert.ok(!names.some((name) => /^moodle_agent_/i.test(name)));
});
