import assert from "node:assert/strict";
import { userInfo } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import {
  environmentForOthers,
  readPaths,
  readSettings,
} from "../src/settings.ts";
import { Home } from "./agent.ts";

const chosen = resolve("chosen");
const SYSTEMS = ["linux", "darwin", "win32"] as const;

/** Until the end of the test. */
function pretender(t: TestContext): (platform: string) => void {
  const real = process.platform;
  const pretend = (value: string) =>
    Object.defineProperty(process, "platform", { value });
  t.after(() => pretend(real));
  return pretend;
}

function dataFile(env: Record<string, string>): string {
  const link = "https://moodle.example.org/calendar/export_execute.php";
  return readSettings({ MOODLE_AGENT_CALENDAR_URL: link, ...env }).dataFile;
}

test("the data goes where each system keeps it", (t) => {
  const pretend = pretender(t);
  // That of the account: `homedir` would follow the variables of the tests.
  const { homedir } = userInfo();
  const usual = {
    linux: join(homedir, ".local", "share"),
    darwin: join(homedir, "Library", "Application Support"),
    win32: join(homedir, "AppData", "Local"),
  };
  const both = { XDG_DATA_HOME: chosen, LOCALAPPDATA: chosen };
  const asked = { linux: chosen, darwin: usual.darwin, win32: chosen };
  for (const system of SYSTEMS) {
    const end = ["moodle-agent-mcp", "calendar.db"];
    pretend(system);
    assert.equal(dataFile({}), join(usual[system], ...end));
    assert.equal(dataFile(both), join(asked[system], ...end));
  }
  // The standard says to ignore a relative folder.
  pretend("linux");
  assert.equal(dataFile({ XDG_DATA_HOME: "chosen" }), dataFile({}));
  // Nor can the home folder be the current one.
  for (const home of ["", "chosen"]) {
    for (const system of SYSTEMS) {
      pretend(system);
      const env = { HOME: home, USERPROFILE: home };
      assert.deepEqual(readPaths(env), readPaths({}), `${system}: "${home}"`);
      assert.ok(Object.values(readPaths(env)).every(isAbsolute), system);
    }
  }
});

test("nothing goes out of the home folder that the environment gives", (t) => {
  const pretend = pretender(t);
  const home = new Home();
  t.after(() => home.remove());
  const { HOME, USERPROFILE } = home.env;
  // The second one leaves out the folders that only some systems give.
  for (const env of [home.env, { HOME, USERPROFILE }]) {
    for (const system of SYSTEMS) {
      pretend(system);
      for (const [name, path] of Object.entries(readPaths(env))) {
        const inside = relative(home.folder, path);
        const isInside = !inside.startsWith("..") && !isAbsolute(inside);
        assert.ok(isInside, `${name} on ${system}: ${path}`);
      }
    }
  }
  // Some shells of Windows also give another one, for other programs.
  pretend("win32");
  const both = { HOME: chosen, USERPROFILE };
  assert.deepEqual(readPaths(both), readPaths({ USERPROFILE }));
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
