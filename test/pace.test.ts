import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Memory } from "../src/memory.ts";
import { Pace } from "../src/pace.ts";

let folder: string;
let path: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-pace-"));
  path = join(folder, "requests.db");
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

test("several agents ask Moodle one at a time, with a pause", async () => {
  const PAUSE_MS = 150;
  const turns: { from: number; to: number }[] = [];
  const agents = [1, 2, 3].map(() => new Pace(path, PAUSE_MS));
  await Promise.all(
    [...agents, ...agents].map((pace) =>
      pace.turn(async () => {
        const from = Date.now();
        await sleep(30);
        turns.push({ from, to: Date.now() });
      }),
    ),
  );
  assert.equal(turns.length, 6);
  turns.reduce((before, turn) => {
    // Timers can be a little early.
    assert.ok(turn.from - before.to >= PAUSE_MS - 5);
    return turn;
  });
  if (process.platform !== "win32") {
    assert.equal(statSync(path).mode & 0o077, 0);
  }
});

test("an agent does not wait for ever, and a failure gives the turn back", async () => {
  const other = new Pace(path, 0);
  let release = () => {};
  const held = other.turn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const pace = new Pace(path, 0, 200);
  let wasRun = false;
  const late = pace.turn(async () => {
    wasRun = true;
  });
  await assert.rejects(late, { code: "busy" });
  assert.equal(wasRun, false);
  release();
  await held;
  await assert.rejects(
    pace.turn(async () => {
      throw new Error("failed");
    }),
    /failed/,
  );
  assert.equal(await pace.turn(async () => 1), 1);
});

test("an agent that stopped in the middle does not block the others", async () => {
  await new Pace(path, 0).turn(async () => {});
  const setFreeAt = (instant: number) => {
    const db = new DatabaseSync(path);
    db.prepare("UPDATE turn SET owner = 'gone', free_at = ?").run(instant);
    db.close();
  };
  const next = () => new Pace(path, 0, 150).turn(async () => "mine");
  setFreeAt(Date.now() + 30_000);
  await assert.rejects(next(), { code: "busy" });
  setFreeAt(Date.now() - 1);
  assert.equal(await next(), "mine");
  // The clock of the computer was a year ahead.
  setFreeAt(Date.now() + 365 * 86_400_000);
  assert.equal(await next(), "mine");
});

test("answers are kept for a while, never a failure, and not too many", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  let count = 0;
  const read = async () => ++count;
  const memory = new Memory(2, 100);
  const [first, same] = await Promise.all([
    memory.get("a", read),
    memory.get("a", read),
  ]);
  assert.deepEqual([first, same], [1, 1]);
  await assert.rejects(
    memory.get("b", async () => {
      throw new Error("failed");
    }),
  );
  assert.equal(await memory.get("b", read), 2);
  assert.equal(await memory.get("a", read), 1);
  await memory.get("c", read);
  assert.equal(memory.peek("b"), undefined, "the least used goes first");
  now = 100;
  assert.equal(await memory.peek("a"), 1);
  now = 101;
  assert.equal(memory.peek("a"), undefined);
});
