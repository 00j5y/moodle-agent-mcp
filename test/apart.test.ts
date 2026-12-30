import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Apart } from "../src/apart.ts";
import { Home } from "./agent.ts";

const INTRUDER = fileURLToPath(new URL("./intruder.ts", import.meta.url));

test("what reads documents cannot write, start a program or look elsewhere", async (t) => {
  const home = new Home();
  t.after(() => home.remove());
  const { folder } = home;
  writeFileSync(join(folder, "there"), "before");
  const answer = await new Apart(10_000, INTRUDER).read(folder, "", 60_000);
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

test("an answer that is too long is not kept", async (t) => {
  const home = new Home();
  t.after(() => home.remove());
  const read = (max: number) =>
    new Apart(max, INTRUDER).read<object>(home.folder, "", 60_000);
  assert.deepEqual(await read(10), { refused: "tooHeavy" });
  assert.deepEqual(Object.keys(await read(10_000)), ["main", "thread"]);
});
