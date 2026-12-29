import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Problem, type ProblemCode } from "../src/problem.ts";
import { Store } from "../src/store.ts";

let folder: string;
let file: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-"));
  file = join(folder, "new", "folder", "calendar.db");
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

function openingFailsWith(code: ProblemCode) {
  return assert.rejects(
    Store.use(file, (store) => store.events("any")),
    (error) =>
      error instanceof Problem && error.code === code && error.detail === file,
  );
}

test("only the user can read the data", {
  skip: process.platform === "win32" && "Windows has no such file modes",
}, async () => {
  // The usual setting, which lets everyone read new files.
  const umask = process.umask(0o022);
  after(() => process.umask(umask));
  // While a write is going on, SQLite keeps a second file next to the first.
  await Store.use(file, (store) => {
    store.claimReading("any", () => 1);
    store.saveReading("any", 1, { events: [], unreadable: 0 }, () => {
      const names = readdirSync(join(file, ".."));
      assert.ok(names.includes("calendar.db"));
      for (const path of [".", ...names]) {
        const { mode } = statSync(join(file, "..", path));
        assert.equal(mode & 0o077, 0, path);
      }
      return { changes: [], missing: [] };
    });
  });
});

test("a reading is booked once, whatever process looked at its clock first", async () => {
  await Store.use(file, (store) => {
    const other = new DatabaseSync(file);
    const now = Date.parse("2027-03-20T12:00:00Z");
    // The time is only right if nobody can book a reading after it was taken.
    const claimedAt = store.claimReading("any", () => {
      assert.throws(() => other.exec("BEGIN IMMEDIATE"), /locked/);
      return now;
    });
    other.close();
    assert.equal(claimedAt, now);

    const nothing = { events: [], unreadable: 0 };
    const noChange = () => ({ changes: [], missing: [] });
    store.saveReading("any", now, nothing, noChange);
    for (const adjusted of [1, 1_000, 60_000]) {
      const claim = store.claimReading("any", () => now - adjusted);
      assert.equal(claim, null, `${adjusted} ms back`);
    }
    const setBack = now - 3_600_000;
    assert.equal(
      store.claimReading("any", () => setBack),
      setBack,
    );
  });
});

test("a damaged file is reported and left as it is", async () => {
  await Store.use(file, () => {});
  const good = readFileSync(file);
  const damaged = Buffer.concat([good.subarray(0, 100), Buffer.alloc(5000, 7)]);
  for (const content of [Buffer.from("not a database ".repeat(100)), damaged]) {
    writeFileSync(file, content);
    await openingFailsWith("storeUnreadable");
    assert.deepEqual(readFileSync(file), content);
  }
});

test("a file from a newer version is left as it is", async () => {
  await Store.use(file, () => {});
  const db = new DatabaseSync(file);
  db.exec("PRAGMA user_version = 99");
  db.close();
  const before = readFileSync(file);
  await openingFailsWith("storeTooNew");
  assert.deepEqual(readFileSync(file), before);
});

test("a place that cannot hold data is reported", async () => {
  writeFileSync(join(folder, "new"), "a file where a folder should be");
  await openingFailsWith("storeUnavailable");
});

test("two processes writing, then killed, leave whole readings", {
  timeout: 60_000,
}, async () => {
  const writer = join(import.meta.dirname, "store-writer.ts");
  let last = 0;
  for (let round = 0; round < 6; round++) {
    const writers = ["a", "b"].map((name) =>
      spawn(process.execPath, [writer, file, name], {
        stdio: ["ignore", "pipe", "inherit"],
      }),
    );
    // Each says when it starts writing, and never stops by itself.
    await Promise.all(writers.map(({ stdout }) => once(stdout, "data")));
    await sleep(40 + round * 13);
    for (const child of writers) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }

    await Store.use(file, (store) => {
      const events = store.events("shared");
      const [first] = events;
      assert.equal(events.length, 300);
      assert.ok(events.every(({ title }) => title === first?.title));
    });
    const db = new DatabaseSync(file);
    const check = db.prepare("PRAGMA integrity_check").get();
    const { total } =
      db.prepare("SELECT max(id) total FROM change").get() ?? {};
    db.close();
    assert.equal(check?.integrity_check, "ok");
    assert.ok(Number(total) > last, "writing went on after the last crash");
    last = Number(total);
  }
});
