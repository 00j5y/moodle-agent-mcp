import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Connections } from "../src/connections.ts";
import { readSettings } from "../src/settings.ts";
import { cli, Home } from "./agent.ts";
import { Browser } from "./fake-moodle/browser.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { leaked } from "./leaks.ts";

const fake = fileURLToPath(new URL("fake-browser.ts", import.meta.url));
const RECEIVE = ["signin", "--from-stdin", "--key-file"];

let home: Home;
let moodle: FakeMoodle;

beforeEach(async () => {
  home = new Home();
  moodle = await startFakeMoodle();
});

afterEach(async () => {
  await moodle.close();
  home.remove();
});

/** What `signin --print-session` writes on the user's own computer. */
async function sent(): Promise<{ line: string; value: string }> {
  const browser = new Browser();
  await browser.signIn(moodle);
  const value = browser.cookies.get("MoodleSession") ?? "";
  const cookies = [{ name: "MoodleSession", value }];
  moodle.requests.length = 0;
  return { line: `${JSON.stringify({ site: moodle.url, cookies })}\n`, value };
}

const vault = () => new Connections(readSettings(home.env)).vault.read();

function assertNotShown(said: string, value: string): void {
  assert.deepEqual(leaked([value], said), []);
  for (const path of home.files()) {
    assert.deepEqual(leaked([value], readFileSync(path)), [], path);
  }
}

test("signing in for a server writes the session alone, and keeps nothing", {
  skip: process.platform === "win32" && "Windows cannot start a fake browser",
}, async () => {
  const { value } = await sent();
  const program = join(home.folder, "browser");
  writeFileSync(
    program,
    `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`,
  );
  chmodSync(program, 0o700);
  const child = spawn(
    process.execPath,
    [cli, "signin", moodle.url, "--print-session"],
    {
      env: {
        ...home.env,
        MOODLE_AGENT_BROWSER: program,
        DISPLAY: ":0",
        FAKE_PAGE: `${moodle.url}/my/`,
        FAKE_SESSION: value,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let written = "";
  let said = "";
  child.stdout.setEncoding("utf8").on("data", (text) => {
    written += text;
  });
  child.stderr.setEncoding("utf8").on("data", (text) => {
    said += text;
  });
  const [code] = await once(child, "close");
  assert.equal(code, 0, said);
  assert.deepEqual(JSON.parse(written), {
    site: moodle.url,
    cookies: [{ name: "MoodleSession", value }],
  });
  assert.equal(written.split("\n").length, 2, "one line, nothing else");
  assertNotShown(said, value);
  assert.equal(home.file("vault.db"), "");

  // What it wrote is what the server takes.
  const server = new Home();
  try {
    await server.run(RECEIVE, written);
  } finally {
    server.remove();
  }
});

test("the session never goes to a file", async () => {
  const file = join(home.folder, "session.json");
  const output = openSync(file, "w");
  const child = spawn(
    process.execPath,
    [cli, "signin", moodle.url, "--print-session"],
    // No browser here: it must be refused before one is looked for.
    { env: home.env, stdio: ["ignore", output, "pipe"] },
  );
  closeSync(output);
  let said = "";
  child.stderr?.setEncoding("utf8").on("data", (text) => {
    said += text;
  });
  const [code] = await once(child, "close");
  assert.equal(code, 1, said);
  assert.match(said, /never to the screen or to a file/);
  assert.equal(readFileSync(file, "utf8"), "");
  assert.equal(moodle.requests.length, 0);
});

test("a session sent through a pipe is checked, then kept", async () => {
  const { line, value } = await sent();
  const said = await home.run(RECEIVE, line);
  assertNotShown(said, value);
  assert.equal((await vault()).session?.cookies[0]?.value, value);
  assert.ok(moodle.requests.length > 0);
});

test("a session that has ended is not kept", async () => {
  const { line, value } = await sent();
  moodle.expireSessions();
  const said = await home.fail(RECEIVE, line);
  assert.match(said, /does not accept this session/);
  assertNotShown(said, value);
  assert.equal(home.file("vault.db") === "" || home.isVaultEmpty(), true);
});

test("what is not a session is refused without being quoted", async () => {
  const { value } = await sent();
  const site = moodle.url;
  const cookie = (name: string, value: string) => ({ name, value });
  for (const line of [
    value,
    "{}",
    JSON.stringify({ site, cookies: [] }),
    JSON.stringify({ site, cookies: [cookie("TGC", value)] }),
    JSON.stringify({
      site,
      cookies: [cookie("MoodleSession", `${value}; a=1`)],
    }),
    JSON.stringify({
      site: "nowhere",
      cookies: [cookie("MoodleSession", value)],
    }),
    "x".repeat(10_000),
  ]) {
    const said = await home.fail(RECEIVE, line);
    assert.match(said, /is not a session/);
    assertNotShown(said, value);
  }
  assert.equal(moodle.requests.length, 0);
});

test("the two options are for signin only, one at a time", async () => {
  for (const args of [
    ["status", "--from-stdin"],
    ["signin", "--from-stdin", "--print-session"],
    ["signin", moodle.url, "--from-stdin"],
  ]) {
    await home.fail(args);
  }
  assert.equal(moodle.requests.length, 0);
});
