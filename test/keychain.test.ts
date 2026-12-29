import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Result, systemKeychain } from "../src/keychain.ts";
import { Vault } from "../src/vault.ts";
import { Home } from "./agent.ts";
import { leaked } from "./leaks.ts";
import { onRealSystem } from "./system.ts";

const KEY = randomBytes(32).toString("hex");
const SYSTEMS = ["darwin", "win32", "linux"] as const;

/** A system tool that always answers the same, and what it was asked. */
function answering(answers: (Partial<Result> | null)[]) {
  const calls: { command: string; args: string[]; input: string }[] = [];
  const run = async (command: string, args: string[], input = "") => {
    calls.push({ command, args, input });
    const answer = answers[calls.length - 1] ?? answers.at(-1) ?? null;
    return answer && { code: 0, stdout: "", stderr: "", ...answer };
  };
  return { calls, run };
}

test("the key goes through standard input, never through arguments", async () => {
  for (const system of SYSTEMS) {
    const { calls, run } = answering([{ stdout: `${KEY}\n` }]);
    const keychain = systemKeychain("vault-1", system, run);
    await keychain.write(KEY);
    assert.equal(await keychain.read(), KEY);
    await keychain.erase();
    assert.ok(calls[0]?.input.includes(KEY), system);
    for (const { command, args } of calls) {
      assert.deepEqual(leaked([KEY], [command, ...args].join("\n")), []);
      const all = `${args.join(" ")} ${calls[0]?.input}`;
      assert.match(all, /moodle-agent-mcp.*vault-1/s);
    }
  }
});

test("tells an absent key from a keychain that refuses or is missing", async () => {
  const notFound = { darwin: 44, win32: 44, linux: 1 };
  const refusals: Record<string, Partial<Result>[]> = {
    // Locked, wrong password, cancelled, stopped for taking too long.
    darwin: [{ code: 36 }, { code: 51 }, { code: 128 }, { code: null }],
    win32: [{ code: 45 }, { code: 1 }, { code: null }],
    linux: [{ code: null }],
  };
  for (const system of SYSTEMS) {
    const keychain = (...answers: (Partial<Result> | null)[]) =>
      systemKeychain("vault-1", system, answering(answers).run);
    const nothing = keychain({ code: notFound[system] }, {});
    assert.equal(await nothing.read(), null, system);
    await keychain({ code: notFound[system] }, {}).erase();
    for (const refusal of refusals[system] ?? []) {
      const refused = { code: "keychainRefused" };
      await assert.rejects(keychain(refusal).read(), refused);
      await assert.rejects(keychain(refusal).write(KEY), refused);
      await assert.rejects(keychain(refusal).erase(), refused);
    }
    const missing = { code: "keychainMissing" };
    await assert.rejects(keychain(null).read(), missing);
    await assert.rejects(keychain(null).write(KEY), missing);
    await assert.rejects(keychain(null).erase(), missing);
  }
});

test("understands the one exit code of the Linux tool", async () => {
  const linux = (...answers: Partial<Result>[]) =>
    systemKeychain("vault-1", "linux", answering(answers).run);
  const failed = { code: 1 };
  const locked = {
    stdout: "[/1]\n",
    stderr: "secret-tool: Cannot get secret of a locked object",
  };
  const noBus = { code: 1, stderr: "secret-tool: Cannot autolaunch D-Bus" };
  for (const [answer, code] of [
    [locked, "keychainRefused"],
    [noBus, "keychainMissing"],
  ] as const) {
    await assert.rejects(linux(failed, answer).read(), { code });
    await assert.rejects(linux(failed, answer).erase(), { code });
  }
  const stderr = "secret-tool: Cannot create an item in a locked collection";
  const refused = { code: "keychainRefused" };
  await assert.rejects(linux({ code: 1, stderr }).write(KEY), refused);
  await assert.rejects(linux(noBus).write(KEY), { code: "keychainMissing" });
});

test(
  "the keychain of this computer keeps a key, then forgets it",
  onRealSystem,
  async () => {
    // An entry of its own: no other can have this name.
    const keychain = systemKeychain(`test-${randomBytes(8).toString("hex")}`);
    try {
      assert.equal(await keychain.read(), null);
      await keychain.write(KEY);
      assert.equal(await keychain.read(), KEY);
      await keychain.write(KEY.toUpperCase());
      assert.equal(await keychain.read(), KEY.toUpperCase(), "replaced");
    } finally {
      await keychain.erase();
    }
    assert.equal(await keychain.read(), null);
    await keychain.erase(); // Nothing to erase is not a failure.

    // The entry of a vault depends on its folder: this one is new.
    const home = new Home();
    const keyFile = join(home.folder, "vault.key");
    const path = join(home.folder, "data", "vault.db");
    const vault = new Vault(path, keyFile);
    try {
      await vault.prepare();
      await vault.update((secrets) => {
        secrets.calendar = "https://moodle.example.org/secret";
      });
      assert.equal(await vault.keyPlace(), "keychain");
      assert.equal(existsSync(keyFile), false, "no silent fallback");
      const before = readFileSync(path);
      assert.deepEqual(await new Vault(path, keyFile).read(), {
        calendar: "https://moodle.example.org/secret",
      });
      assert.deepEqual(readFileSync(path), before);
    } finally {
      assert.equal(await vault.erase(), null);
      home.remove();
    }
  },
);
