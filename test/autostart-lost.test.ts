import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import {
  assertNothingLeft,
  isThere,
  off,
  on,
  onLinux,
  ready,
  systemd,
} from "./autostart-home.ts";
import { home } from "./reminder-home.ts";

const lose = {
  "our file": () => rmSync(home.file("autostart.json")),
  "our folder": () =>
    rmSync(dirname(home.file("autostart.json")), { recursive: true }),
};

for (const [what, remove] of Object.entries(lose)) {
  test(
    `without ${what}, the system is still told to forget it`,
    onLinux,
    async () => {
      for (const [command, answer] of [
        [["autostart", "off"], /^Stopped, and removed from what this/m],
        [["signout"], /^Erased from this computer/m],
      ] as const) {
        await ready();
        await on();
        const { pid } = systemd;
        remove();
        assert.equal(systemd.isEnabled, true);
        assert.match(await home.run([...command]), answer);
        assertNothingLeft(command[0]);
        assert.equal(isThere(pid), false);
      }
      assert.match(await off(), /nothing to stop/);
    },
  );
}

test(
  "a system that does not answer is told, not taken for a yes",
  onLinux,
  async () => {
    await ready();
    await on();
    rmSync(home.file("autostart.json"));
    systemd.set("absent");
    const said = await home.fail(["signout"]);
    assert.match(said, /The system did not answer: it may still start this/);
    assert.ok(home.isVaultEmpty(), "the rest is erased");
  },
);
