import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Apart } from "../src/apart.ts";
import { Home } from "./agent.ts";

const INTRUDER = fileURLToPath(new URL("./intruder.ts", import.meta.url));

interface Attempts {
  main: Record<string, boolean>;
  thread: Record<string, boolean>;
  env: Record<string, string>;
}

async function tryFrom(folder: string): Promise<Attempts> {
  const apart = new Apart(100_000, INTRUDER);
  const answer = await apart.read<Attempts>(folder, "", 60_000);
  assert.ok("env" in answer, JSON.stringify(answer));
  return answer;
}

test("what reads documents cannot write, start a program or look elsewhere", async (t) => {
  const home = new Home();
  t.after(() => home.remove());
  const { folder } = home;
  writeFileSync(join(folder, "there"), "before");
  const { env, ...answer } = await tryFrom(folder);
  const refused = {
    write: true,
    change: true,
    remove: true,
    mkdir: true,
    read: true,
    sqlite: true,
    start: true,
    ownFiles: false,
  };
  assert.deepEqual(answer, { main: refused, thread: refused });
  assert.deepEqual(readdirSync(folder), ["there"]);
  assert.equal(readFileSync(join(folder, "there"), "utf8"), "before");
});

test("what reads documents is not given the variables of the server", async (t) => {
  const home = new Home();
  // Agents can give the calendar link this way, next to the keys of others.
  const given = {
    MOODLE_AGENT_CALENDAR_URL: "https://moodle.example.org/export",
    SOMEONE_ELSES_KEY: "0123456789",
  };
  Object.assign(process.env, given);
  t.after(() => {
    for (const name of Object.keys(given)) delete process.env[name];
    home.remove();
  });
  // Systems add some of their own.
  const { env } = await tryFrom(home.folder);
  const leaked = Object.keys(given).filter((name) => name in env);
  assert.deepEqual(leaked, []);
});

test("an answer that is too long is not kept", async (t) => {
  const home = new Home();
  t.after(() => home.remove());
  const read = (max: number) =>
    new Apart(max, INTRUDER).read<object>(home.folder, "", 60_000);
  assert.deepEqual(await read(10), { refused: "tooHeavy" });
  assert.deepEqual(Object.keys(await read(100_000)), ["main", "thread", "env"]);
});
