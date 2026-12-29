import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { endAll, running, withCleanup } from "./system.ts";

test("programs are found by their arguments, until they have ended", async () => {
  const mark = randomUUID();
  const waits = "setInterval(() => {}, 1000)";
  const child = spawn(process.execPath, ["-e", waits, mark]);
  const found = await running(mark);
  assert.deepEqual(
    found.map(({ pid }) => pid),
    [child.pid],
  );
  assert.ok(found[0]?.arguments.includes("setInterval"));
  await endAll(mark);
  assert.deepEqual(await running(mark), []);
});

test("a failure is not hidden by the cleaning up that fails after it", async () => {
  const reports: string[] = [];
  const fails = (message: string) => async () => {
    throw new Error(message);
  };
  const report = (text: string) => void reports.push(text);
  await assert.rejects(
    withCleanup(fails("the cause"), fails("a consequence"), report),
    /the cause/,
  );
  assert.deepEqual(reports, ["then, cleaning up: Error: a consequence"]);
  await assert.rejects(
    withCleanup(async () => {}, fails("a consequence"), report),
    /a consequence/,
    "alone, it is a failure too",
  );
});
