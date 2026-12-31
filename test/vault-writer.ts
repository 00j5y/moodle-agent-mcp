import { writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Vault } from "../src/vault.ts";
import { Turns } from "./writers.ts";

/**
 * Adds cookies to a vault, one change at a time, until done or killed. With a
 * moment to be cut at, its last write goes no further: `changed`, all of it is
 * there but its end, `spilled`, and the file itself has begun to change.
 */
const [, , file = "", keyFile = "", count = "", name = "", cutAt] =
  process.argv;
/** Whoever has to kill it may have gone. */
const HELD_MS = 60_000;

const vault = new Vault(file, keyFile);
await vault.prepare("file");
const turns = new Turns();
let isLast = false;
if (cutAt) {
  const { exec } = DatabaseSync.prototype;
  DatabaseSync.prototype.exec = function (sql) {
    if (isLast && sql === "COMMIT") {
      // At once: nothing else runs from here on.
      writeSync(1, "held 0\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HELD_MS);
      process.exit(1);
    }
    exec.call(this, sql);
    // What a write changes stays in memory as long as it has room there.
    if (cutAt === "spilled" && sql === "BEGIN IMMEDIATE") {
      exec.call(this, "PRAGMA cache_size = 1");
    }
  };
}
for (let turn = 0; turn < Number(count); turn += 1) {
  turns.asks();
  await vault.update((secrets) => {
    turns.enters();
    turns.writes();
    isLast = turn === Number(count) - 1;
    const health = { attemptedAt: 0, okAt: null, problem: null };
    secrets.session ??= { site: "", cookies: [], signedInAt: 0, health };
    const length = cutAt && isLast ? 100_000 : 50;
    secrets.session.cookies.push({ name, value: `${turn}`.repeat(length) });
  });
  await turns.leaves();
}
