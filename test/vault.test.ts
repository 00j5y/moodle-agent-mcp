import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, {
  chmodSync,
  copyFileSync,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { KeyPlace } from "../src/keychain.ts";
import { Problem, type ProblemCode } from "../src/problem.ts";
import { type Secrets, Vault } from "../src/vault.ts";
import { Home } from "./agent.ts";
import { leaked } from "./leaks.ts";
import { Writers } from "./writers.ts";

const LINK = "https://moodle.example.org/export.php?authtoken=0123456789abcdef";
const KEY = {
  site: "https://moodle.example.org",
  token: "abcdef0123456789",
  health: { attemptedAt: 0, okAt: null, problem: null },
};

let home: Home;
let file: string;
let keyFile: string;
/** What the keychain was asked for, and whether it refuses. */
let asked: string[];
let isLocked: boolean;

beforeEach(() => {
  home = new Home();
  asked = [];
  isLocked = false;
  file = join(home.folder, "data", "vault.db");
  keyFile = join(home.folder, "settings", "vault.key");
});

afterEach(() => home.remove());

/** Never the true one of this computer: see `keychain.test.ts`. */
const open = () => new Vault(file, keyFile, keychain);

function keychain(account: string): KeyPlace {
  const answer = async (action: string) => {
    asked.push(`${action} ${account}`);
    if (isLocked) throw new Problem("keychainRefused");
    return null;
  };
  return {
    read: () => answer("read"),
    write: async () => assert.fail("no key goes there"),
    erase: async () => void (await answer("erase")),
  };
}

async function filled(content: Secrets = { calendar: LINK }): Promise<Vault> {
  const vault = open();
  await vault.prepare("file");
  await vault.update(put(content));
  return vault;
}

const put = (content: Secrets) => (secrets: Secrets) => {
  Object.assign(secrets, content);
};

/**
 * Prepares another vault, with its own key. Returns what puts both in the place
 * of ours at once, as another program would.
 */
async function anotherVault(): Promise<() => void> {
  const [ours, ourKey] = [file, keyFile];
  file = join(home.folder, "other", "vault.db");
  keyFile = join(home.folder, "other settings", "vault.key");
  await filled({ calendar: `${LINK}&new` });
  const [other, otherKey] = [file, keyFile];
  [file, keyFile] = [ours, ourKey];
  return () => {
    const db = new DatabaseSync(ours);
    db.prepare("ATTACH ? AS new").run(other);
    db.exec("REPLACE INTO main.vault SELECT * FROM new.vault");
    db.close();
    copyFileSync(otherKey, ourKey);
  };
}

/** From now on. */
function countKeyReads(t: TestContext): () => number {
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const { mock } = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  return () =>
    mock.calls.filter(({ arguments: [path] }) => path === keyFile).length;
}

const fails = (promise: Promise<unknown>, code: ProblemCode) =>
  assert.rejects(promise, { code });

test("gives back what was put in it, and writes none of it in clear", async () => {
  assert.deepEqual(await open().read(), {}, "nothing before the first use");
  assert.equal(existsSync(dirname(file)), false, "looking creates nothing");

  await filled();
  assert.deepEqual(await open().read(), { calendar: LINK });
  const key = readFileSync(keyFile, "utf8");
  for (const path of home.files()) {
    const data = readFileSync(path);
    assert.deepEqual(leaked([LINK, "0123456789abcdef"], data), [], path);
    if (path !== keyFile) assert.deepEqual(leaked([key], data), [], path);
  }
});

test("other cookies that an older version kept are never given back", async () => {
  const cookie = (name: string) => ({ name, value: `value of ${name}` });
  const health = { attemptedAt: 0, okAt: null, problem: null };
  const vault = await filled({
    calendar: LINK,
    session: {
      site: "https://moodle.example.org",
      cookies: ["JSESSIONID", "MoodleSession", "SERVERID"].map(cookie),
      signedInAt: 0,
      health,
    },
  });
  const kept = [cookie("MoodleSession")];
  assert.deepEqual((await vault.read()).session?.cookies, kept);

  const size = () => {
    const db = new DatabaseSync(file);
    const row = db.prepare("SELECT length(data) AS size FROM vault").get();
    db.close();
    return Number(row?.size);
  };
  // The size of the encrypted data is the one of the text in it.
  const before = size();
  await vault.update(() => {});
  assert.ok(size() < before - 60, "gone from the file with the next write");
  assert.deepEqual((await vault.read()).session?.cookies, kept);
});

test("the same content never looks the same twice", async () => {
  const vault = await filled();
  const row = () => {
    const db = new DatabaseSync(file);
    const { nonce, data } = db.prepare("SELECT * FROM vault").get() ?? {};
    db.close();
    return Buffer.concat([nonce, data] as Uint8Array[]).toString("hex");
  };
  const before = row();
  await vault.update(() => {});
  assert.notEqual(row().slice(0, 24), before.slice(0, 24));
  assert.notEqual(row().slice(24), before.slice(24));
});

test("refuses a file that somebody changed, and leaves it as it is", async () => {
  await filled();
  for (const change of [
    "data = CAST(iif(substr(data, 1, 1) = x'00', x'01', x'00') || substr(data, 2) AS BLOB)",
    "data = CAST(substr(data, 1, length(data) - 1) AS BLOB)",
    "data = x''",
    "tag = randomblob(16)",
    "tag = x'00'",
    // The start of the right one: easier to forge, and accepted by Node.js.
    "tag = substr(tag, 1, 4)",
    "tag = substr(tag, 1, 8)",
    "tag = substr(tag, 1, 12)",
    "tag = substr(tag, 1, 15)",
    "nonce = randomblob(12)",
    "nonce = x''",
    "key_place = 'elsewhere'",
  ]) {
    const original = readFileSync(file);
    const db = new DatabaseSync(file);
    db.exec(`UPDATE vault SET ${change}`);
    db.close();
    const changed = readFileSync(file);
    await fails(open().read(), "vaultDamaged");
    await fails(open().prepare("file"), "vaultDamaged");
    await fails(
      open().update(() => assert.fail()),
      "vaultDamaged",
    );
    assert.deepEqual(readFileSync(file), changed, change);
    writeFileSync(file, original);
  }
  assert.deepEqual(await open().read(), { calendar: LINK });
});

test("without the right key: says it, erases nothing, makes no other", async () => {
  await filled();
  const key = readFileSync(keyFile, "utf8");
  const before = readFileSync(file);
  for (const wrong of [null, "", "not a key", "0".repeat(64)]) {
    if (wrong === null) rmSync(keyFile);
    else writeFileSync(keyFile, wrong, { mode: 0o600 });
    await fails(open().read(), "vaultKeyMissing");
    await fails(open().prepare("file"), "vaultKeyMissing");
    assert.equal(existsSync(keyFile), wrong !== null);
  }
  assert.deepEqual(readFileSync(file), before);
  writeFileSync(keyFile, key);
  assert.deepEqual(await open().read(), { calendar: LINK });
});

test("reading again also looks for the key again", async () => {
  await filled();
  const vault = open();
  assert.deepEqual(await vault.read(), { calendar: LINK });
  rmSync(keyFile);
  assert.deepEqual(await vault.read(), { calendar: LINK }, "asked only once");
  await fails(vault.readAgain(), "vaultKeyMissing");
});

test("asked together, the key is read only once", async (t) => {
  await filled();
  const vault = open();
  const reads = countKeyReads(t);
  const read = { calendar: LINK };
  assert.deepEqual(
    await Promise.all([
      vault.read(),
      vault.read(),
      vault.update(put({ key: KEY })),
      vault.prepare("file"),
    ]),
    [read, read, true, false],
  );
  assert.equal(reads(), 1);
});

test("a key that could not be read is asked for again", async (t) => {
  await filled();
  const key = readFileSync(keyFile, "utf8");
  const vault = open();
  rmSync(keyFile);
  await Promise.all([
    fails(vault.read(), "vaultKeyMissing"),
    fails(vault.read(), "vaultKeyMissing"),
  ]);
  writeFileSync(keyFile, key, { mode: 0o600 });
  const reads = countKeyReads(t);
  assert.deepEqual(await vault.read(), { calendar: LINK });
  assert.equal(reads(), 1);
});

test("a key still being read is not kept once it is erased", async () => {
  await filled();
  const data = readFileSync(file);
  const vault = open();
  // Up to its first pause, `read` has only asked for the key.
  const late = vault.read();
  assert.equal(await vault.erase(), null);
  await late;
  writeFileSync(file, data);
  await fails(vault.read(), "vaultKeyMissing");
});

test("reading again does not wait for a key asked for before", async () => {
  await filled();
  const vault = open();
  const late = vault.read();
  rmSync(keyFile);
  await fails(vault.readAgain(), "vaultKeyMissing");
  assert.deepEqual(await late, { calendar: LINK });
  await fails(vault.read(), "vaultKeyMissing");
});

test("a new key is not taken for the one still being read", async () => {
  await filled();
  const replace = await anotherVault();
  const vault = open();
  const late = vault.read();
  replace();
  assert.deepEqual(await vault.read(), { calendar: `${LINK}&new` });
  assert.deepEqual(await late, { calendar: LINK });
});

test("a file beyond use is kept, until the user erases everything", async () => {
  for (const [content, code, refusal] of [
    ["damaged ".repeat(1000), "vaultDamaged", null],
    ["damaged ".repeat(1000), "vaultDamaged", "keychainRefused"],
    [null, "storeTooNew", null],
    [null, "storeTooNew", "keychainRefused"],
  ] as const) {
    asked = [];
    isLocked = refusal !== null;
    await filled();
    if (content) writeFileSync(file, content);
    else {
      const db = new DatabaseSync(file);
      db.exec("PRAGMA user_version = 99");
      db.close();
    }
    const before = readFileSync(file);
    await fails(open().read(), code);
    await fails(open().prepare("file"), code);
    assert.deepEqual(readFileSync(file), before);
    assert.deepEqual(asked, []);
    // Its key can be in either place, and the keychain may refuse to answer.
    assert.equal((await open().erase())?.code ?? null, refusal);
    assert.match(asked.join(), /^erase vault-[0-9a-f]{16}$/);
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(keyFile), false);
  }
});

test("never moves the key to another place by itself", async () => {
  const vault = await filled();
  await fails(vault.prepare("keychain"), "keyPlace");
  assert.equal(await vault.prepare(), false, "goes on with the one chosen");
  assert.equal(await vault.keyPlace(), "file");
});

test("an unused vault leaves no key behind, a used one stays", async () => {
  const vault = open();
  assert.equal(await vault.prepare("file"), true);
  await vault.discardIfEmpty();
  assert.equal(existsSync(keyFile), false);
  assert.deepEqual(await vault.read(), {});

  await filled();
  await vault.discardIfEmpty();
  assert.deepEqual(await open().read(), { calendar: LINK });
});

test("a new key that cannot be read or erased is told, with its file", async (t) => {
  const failure = (code: string) => () => {
    throw Object.assign(new Error(code), { code });
  };
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(fs, "readFileSync", failure("EIO"));
  t.mock.method(fs, "rmSync", failure("EPERM"));
  syncBuiltinESMExports();
  await assert.rejects(open().prepare("file"), {
    code: "keyLeft",
    detail: keyFile,
  });
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.match(readFileSync(keyFile, "utf8"), /^[0-9a-f]{64}$/);
  assert.equal(await open().keyPlace(), null, "nothing was saved with it");
  assert.equal(await open().prepare("file"), true, "the next one replaces it");
});

test("once erased, nothing comes back from a program still running", async () => {
  const vault = await filled();
  const data = readFileSync(file);
  assert.ok(data.length > 0);
  assert.equal(await open().erase(), null);
  assert.equal(existsSync(keyFile), false);
  assert.equal(await vault.update(put({ calendar: LINK })), false);
  assert.deepEqual(await vault.read(), {});
  // A new vault gets a new key, that the running program finds.
  await filled({ calendar: `${LINK}&new` });
  assert.deepEqual(await vault.read(), { calendar: `${LINK}&new` });
});

test("a vault made again while its key was read is not taken for the old one", async () => {
  const vault = await filled();
  const replace = await anotherVault();
  // Up to its first pause, `update` has only looked at the old vault.
  const late = vault.update(({ calendar }) => {
    assert.equal(calendar, `${LINK}&new`);
  });
  replace();
  assert.equal(await late, true);
});

test("a vault that another program is erasing is not said to have lost its key", async () => {
  await filled();
  const eraser = spawn(process.execPath, [
    fileURLToPath(new URL("vault-eraser.ts", import.meta.url)),
    file,
    keyFile,
  ]);
  const ended = once(eraser, "close");
  await once(eraser.stdout, "data");
  // All of them find the vault before it goes.
  const late = [
    open().read(),
    open().update(put({ calendar: LINK })),
    open().prepare("file"),
  ];
  assert.deepEqual(await Promise.all(late), [{}, false, true]);
  assert.deepEqual(await ended, [0, null]);
});

test("only its user can open the files, even restored from a copy", {
  skip: process.platform === "win32" && "Windows has no such modes",
}, async () => {
  const mode = (path: string) => statSync(path).mode & 0o777;
  await filled();
  assert.deepEqual([file, keyFile].map(mode), [0o600, 0o600]);
  assert.deepEqual([dirname(file), dirname(keyFile)].map(mode), [0o700, 0o700]);
  chmodSync(file, 0o644);
  chmodSync(keyFile, 0o644);
  await open().read();
  assert.deepEqual([file, keyFile].map(mode), [0o600, 0o600]);
});

test("a write starts from what another has just written, and holds it out", async () => {
  await filled({});
  // Both have opened the vault before one of them writes.
  await Promise.all([
    open().update(put({ calendar: LINK })),
    open().update((secrets) => {
      put({ key: KEY })(secrets);
      const other = new DatabaseSync(file, { timeout: 0 });
      assert.throws(() => other.exec("BEGIN IMMEDIATE"), /locked/);
      other.close();
    }),
  ]);
  assert.deepEqual(await open().read(), { calendar: LINK, key: KEY });
});

test("asking for a vault that is there waits for nobody", async () => {
  await filled();
  const other = new DatabaseSync(file);
  other.exec("BEGIN IMMEDIATE");
  try {
    assert.equal(await open().prepare("file"), false);
  } finally {
    other.close();
  }
});

test("two programs that write together lose nothing", {
  timeout: 120_000,
}, async (t) => {
  const names = ["MoodleSessiona", "MoodleSessionb"];
  const args = names.map((name) => [file, keyFile, "40", name]);
  await new Writers(t, "vault-writer.ts").run(args);
  const cookies = (await open().read()).session?.cookies ?? [];
  for (const writer of names) {
    const values = cookies.filter(({ name }) => name === writer);
    assert.deepEqual(
      values.map(({ value }) => value),
      Array.from({ length: 40 }, (_, turn) => `${turn}`.repeat(50)),
    );
  }
});

test("a write that is cut leaves the vault whole", {
  timeout: 45_000,
}, async (t) => {
  const programs = new Writers(t, "vault-writer.ts");
  const given = [file, keyFile];
  const cookies = async () => (await open().read()).session?.cookies ?? [];
  // Large enough for a cut write to have something to put back.
  const large = { name: "MoodleSession", value: "0".repeat(100_000) };
  const { site, health } = KEY;
  await filled({ session: { site, cookies: [large], signedInAt: 0, health } });
  let known = await cookies();
  for (let round = 0; round < 6; round += 1) {
    // Wherever it is by then: in a write, or between two of them.
    await programs.run(
      [[...given, "100000", "MoodleSession"]],
      async ([writer]) => {
        await writer?.next("wrote");
        await writer?.isWriting(round / 8);
        writer?.stop();
      },
    );
    const now = await cookies();
    assert.ok(now.length > known.length, "what was written before is there");
    assert.deepEqual(now.slice(0, known.length), known);
    known = now;

    // In a write for certain: this one waits there to be stopped.
    const cutAt = round % 2 === 0 ? "changed" : "spilled";
    const before = readFileSync(file);
    await programs.run(
      [[...given, "1", "MoodleSession", cutAt]],
      async ([writer]) => {
        await writer?.next("held");
        writer?.stop();
      },
    );
    assert.ok(existsSync(`${file}-journal`), "stopped during a write");
    const isWhole = readFileSync(file).equals(before);
    assert.equal(isWhole, cutAt === "changed", "how far it had gone");
    assert.deepEqual(await cookies(), known, "as if it had not begun");
  }
  const db = new DatabaseSync(file);
  const check = db.prepare("PRAGMA integrity_check").get();
  db.close();
  assert.equal(check?.integrity_check, "ok");
});
