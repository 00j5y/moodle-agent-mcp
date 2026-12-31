import assert from "node:assert/strict";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, beforeEach, test } from "node:test";
import { Problem, type ProblemCode } from "../src/problem.ts";
import { Store } from "../src/store.ts";
import { type Writer, Writers } from "./writers.ts";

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

const needsModes = {
  skip: process.platform === "win32" && "Windows has no such file modes",
};

function modeOf(path: string): string {
  return (statSync(path).mode & 0o777).toString(8);
}

test("only the user can read the data", needsModes, async () => {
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

/** Saves one reading, and gives the modes of the files SQLite has then. */
function modesWhileWriting(
  check: () => void = () => {},
): Promise<Record<string, string>> {
  return Store.use(file, (store) => {
    let modes: [string, string][] = [];
    const now = store.claimReading("any", Date.now) ?? assert.fail("not due");
    store.saveReading("any", now, { events: [], unreadable: 0 }, () => {
      const names = readdirSync(dirname(file));
      modes = names.map((name) => [name, modeOf(join(dirname(file), name))]);
      check();
      return { changes: [], missing: [] };
    });
    return Object.fromEntries(modes);
  });
}

test(
  "a file others could read is closed to them before any writing",
  needsModes,
  async () => {
    mkdirSync(dirname(file), { recursive: true });
    for (const mode of [0o644, 0o666, 0o640]) {
      // Someone's restored copy, with what a cut write leaves next to it.
      for (const suffix of ["", "-journal", "-wal", "-shm"]) {
        writeFileSync(file + suffix, "");
        chmodSync(file + suffix, mode);
      }
      chmodSync(dirname(file), 0o755);
      const modes = await modesWhileWriting();
      assert.equal(modes["calendar.db"], "600");
      assert.deepEqual([...new Set(Object.values(modes))], ["600"]);
      assert.equal(modeOf(dirname(file)), "755", "this folder is not ours");
      rmSync(file);
    }
  },
);

test(
  "behind a link, the files next to the real one are closed too",
  needsModes,
  async () => {
    const real = join(folder, "elsewhere", "real.db");
    mkdirSync(dirname(real));
    mkdirSync(dirname(file), { recursive: true });
    symlinkSync(real, file);
    // SQLite puts its other files next to the real one.
    const files = ["", "-journal", "-wal", "-shm"].map((end) => real + end);
    for (const path of files) {
      writeFileSync(path, "");
      chmodSync(path, 0o644);
    }
    await modesWhileWriting(() => {
      const left = files.filter((path) => existsSync(path));
      assert.ok(left.length > 1, "SQLite left some of them in place");
      for (const path of left) assert.equal(modeOf(path), "600", path);
    });
  },
);

test(
  "nothing is written to a file that stays open to others",
  needsModes,
  async (t) => {
    await Store.use(file, () => {});
    const good = readFileSync(file);
    const refusals = [
      () => {
        throw Object.assign(new Error("refused"), { code: "EPERM" });
      },
      () => {}, // Some disks have no modes and do not say so.
    ];
    t.after(syncBuiltinESMExports);
    for (const refusal of refusals) {
      for (const suffix of ["", "-journal"]) {
        for (const content of [good, Buffer.alloc(0)]) {
          writeFileSync(file, content);
          writeFileSync(file + suffix, suffix ? "" : content);
          chmodSync(file + suffix, 0o644);
          t.mock.method(fs, "chmodSync", refusal);
          syncBuiltinESMExports();
          await assert.rejects(
            modesWhileWriting(),
            (error) =>
              error instanceof Problem &&
              error.code === "storeNotPrivate" &&
              error.detail.endsWith(`calendar.db${suffix}`),
          );
          t.mock.restoreAll();
          syncBuiltinESMExports();
          assert.deepEqual(readFileSync(file), content);
          chmodSync(file, 0o600);
          rmSync(`${file}-journal`, { force: true });
        }
      }
    }
  },
);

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
}, async (t) => {
  const names = ["a", "b"];
  const programs = new Writers(t, "store-writer.ts");
  const cut: string[] = [];
  let last = 0;
  // They never stop by themselves. Each in turn is stopped at some point of a
  // write, and the other one with it. One more round if that came too late.
  for (let round = 0; round < 6 || new Set(cut).size < 2; round++) {
    assert.ok(round < 20, "each must be stopped during a write");
    const target = round % 2;
    const args = names.map((name) => [file, "2000", name]);
    await programs.run(args, async (writers) => {
      await Promise.all(writers.map((writer) => writer.next("wrote")));
      await writers[target]?.isWriting(((round >> 1) % 3) / 4 + 0.2);
      for (const writer of writers) writer.stop();
    });
    // SQLite removes this file at the end of a write: this one was cut.
    if (existsSync(`${file}-journal`)) cut.push(`${names[target]}`);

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
  t.diagnostic(`stopped during a write: ${cut}`);
});

test("a write stopped once it has changed the file is undone", {
  timeout: 45_000,
}, async (t) => {
  const programs = new Writers(t, "store-writer.ts");
  // More than SQLite keeps in memory: the file grows long before the end.
  const run = (name: string, act: (writer: Writer) => Promise<void>) =>
    programs.run([[file, "10000", name]], async ([writer]) => {
      if (writer) await act(writer);
      writer?.stop();
    });
  const read = () => Store.use(file, (store) => store.events("shared"));
  await run("first", (writer) => writer.next("wrote"));
  let before = await read();
  let undone = 0;
  for (let round = 0; undone < 3; round++) {
    assert.ok(round < 20, "it must be stopped once the file has changed");
    const { size } = statSync(file);
    await run(`${round}-`, (writer) =>
      writer.until(() => statSync(file).size > size),
    );
    const isCut = existsSync(`${file}-journal`);
    const now = await read();
    assert.equal(now.length, 300);
    assert.ok(now.every(({ title }) => title === now[0]?.title));
    // Stopped too late, its first write may be over.
    const isUndone = now[0]?.title === before[0]?.title;
    if (isUndone) assert.deepEqual(now, before);
    if (isCut && isUndone) undone++;
    before = now;
  }
  const db = new DatabaseSync(file);
  const check = db.prepare("PRAGMA integrity_check").get();
  db.close();
  assert.equal(check?.integrity_check, "ok");
});
