import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import type { Home } from "./agent.ts";
import type { FakeMoodle } from "./fake-moodle/server.ts";
import { askAll, assertNothingLeaked, faults, trial } from "./leak-trials.ts";

/** Does all that can be done with the connector. Returns all it says. */
async function everything(moodle: FakeMoodle, home: Home, env = {}) {
  let output = "";
  for (const [args, input] of [
    [["calendar", "--key-file"], moodle.calendarUrl],
    [["key", moodle.url, "--key-file"], moodle.key],
    [["status"], ""],
  ] as const) {
    output += (await home.try([...args], { input, env })).output;
  }
  return output + (await askAll({ ...home.env, ...env }));
}

test("no secret gets out", { concurrency: 6 }, async (t) => {
  const trials = Object.entries(faults).map(([name, fault]) =>
    trial(t, `when Moodle answers with ${name}`, async (moodle, home) => {
      // Once when nothing is kept yet, then once with everything to lose.
      const secrets = `${moodle.calendarUrl}&wstoken=${moodle.key}`;
      moodle.addFault({ path: "/moodle/", ...fault(secrets) });
      let output = await everything(moodle, home);
      moodle.clearFaults();
      output += await everything(moodle, home);
      moodle.addFault({ path: "/moodle/", ...fault(secrets) });
      output += await everything(moodle, home);
      assert.match(output, /3 dates read/);
      assert.match(output, /MCP server ready/);
      assertNothingLeaked(moodle, home, output);
    }),
  );
  trials.push(
    trial(t, "when the vault cannot be read any more", async (moodle, home) => {
      let output = await everything(moodle, home);
      const damages: [string, string][] = [
        ["vault.key", "0".repeat(64)],
        ["vault.db", "damaged ".repeat(1000)],
      ];
      for (const [name, damage] of damages) {
        writeFileSync(home.file(name), damage);
        output += await everything(moodle, home);
      }
      output += await everything(moodle, home, { MOODLE_AGENT_LANG: "fr" });
      assert.match(output, /damaged/);
      assertNothingLeaked(moodle, home, output);
    }),
  );
  await Promise.all(trials);
});
