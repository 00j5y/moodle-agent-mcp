import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readPaths } from "../src/settings.ts";
import { cli } from "./agent.ts";
import { isThere, on, ready, status, systemd } from "./autostart-home.ts";
import { home } from "./reminder-home.ts";
import { until } from "./system.ts";

// The same user has this program twice, each with its own data. The system only
// has one place for it.

/**
 * From here on, the commands are those of this installation. A new one each
 * time: they share the folder of the settings, and the key that it holds.
 */
export function use(name: string): string {
  home.env.XDG_DATA_HOME = join(home.folder, name);
  return readPaths(home.env).folder;
}

/** What the system reads at the next login. */
export const started = () => {
  const { XDG_CONFIG_HOME = "" } = home.env;
  const name = "moodle-agent-mcp.service";
  const unit = join(XDG_CONFIG_HOME, "systemd/user", name);
  return existsSync(unit) ? readFileSync(unit, "utf8") : "";
};

export const ours = (folder: string) =>
  existsSync(folder)
    ? readdirSync(folder).filter((name) => /autostart|service/.test(name))
    : [];

const stops = [["autostart", "off"], ["signout"]];

/** Whether ours was on, before the other one took its place. */
export async function leavesTheOtherAlone(wasOn: boolean): Promise<void> {
  for (const command of stops) {
    const names = ["mine", "other"].map((name) => `${name} ${command[0]}`);
    const [ofMine = "", ofOther = ""] = names;
    const mine = use(ofMine);
    if (wasOn) {
      await ready();
      await on();
    }
    const other = use(ofOther);
    await ready();
    await on();
    const { pid } = systemd;
    const kept = ours(other);

    use(ofMine);
    const file = join(mine, "autostart.json");
    assert.equal(existsSync(file), wasOn);
    // As on Windows, where it goes on until the user logs out.
    const args = [cli, "autostart", "run", file];
    const { env } = home;
    const child = wasOn && spawn(process.execPath, args, { env });
    if (child) {
      // Even when this file of tests is stopped for taking too long.
      process.once("exit", () => child.kill("SIGKILL"));
      await until(
        async () => /on, and running/.test(await status()),
        "its start",
      );
    }
    assert.match(
      await status(),
      /^Automatic start: .* this computer starts the reminders of another installation of this program, not these\. .* autostart on/m,
    );

    const said = await home.run(command);
    assert.match(said, /another installation .*: they were left as they/);
    assert.doesNotMatch(said, /^Stopped/m);
    assert.deepEqual(ours(mine), []);
    if (child) await until(() => child.exitCode === 0, "its end");
    assert.ok(isThere(pid), "the other one runs");
    assert.ok(started().includes(other), "and starts again");
    assert.deepEqual(ours(other), kept);
    use(ofOther);
    assert.match(await status(), /on, and running\. Its last pass/);
  }
}
