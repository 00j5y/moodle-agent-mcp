import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { Agent, Home } from "./agent.ts";
import {
  type FakeMoodle,
  type Fault,
  startFakeMoodle,
} from "./fake-moodle/server.ts";
import { leaked } from "./leaks.ts";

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
  const agent = await Agent.start({ ...home.env, ...env });
  try {
    for (const { name } of await agent.tools()) {
      output += (await agent.call(name)).text;
    }
  } finally {
    await agent.close();
  }
  return output + agent.stderr;
}

function assertNothingLeaked(moodle: FakeMoodle, home: Home, output: string) {
  const secrets = [...moodle.secrets, "authtoken", "wstoken="];
  assert.deepEqual(leaked(secrets, output), []);
  for (const path of home.files()) {
    assert.deepEqual(leaked(secrets, readFileSync(path)), [], path);
  }
  for (const { method, refused, connector } of moodle.requests) {
    assert.deepEqual([method, refused, connector], ["GET", false, true]);
  }
}

/** What Moodle can answer to make a secret come back. */
const faults: Record<string, (secrets: string) => Omit<Fault, "path">> = {
  "an error page": (body) => ({ status: 500, body }),
  "another page": (body) => ({ status: 200, body }),
  "a redirect": (location) => ({ status: 303, headers: { location } }),
  "an error of its own": (text) => ({
    status: 200,
    body: JSON.stringify({ exception: text, errorcode: text, message: text }),
  }),
  "nothing at all": () => ({ drop: "before" }),
  "half an answer": () => ({ drop: "midway" }),
};

test("no secret gets out", { concurrency: 4 }, async (t) => {
  const trial = (
    name: string,
    run: (moodle: FakeMoodle, home: Home) => Promise<void>,
  ) =>
    t.test(name, async () => {
      const moodle = await startFakeMoodle();
      const home = new Home();
      try {
        await run(moodle, home);
      } finally {
        await moodle.close();
        home.remove();
      }
    });
  const trials = Object.entries(faults).map(([name, fault]) =>
    trial(`when Moodle answers with ${name}`, async (moodle, home) => {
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
    trial("when the vault cannot be read any more", async (moodle, home) => {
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
