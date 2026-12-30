import assert from "node:assert/strict";
import { test } from "node:test";
import { connect } from "./fake-moodle/signed-in.ts";
import { askAll, assertNothingLeaked, faults, trial } from "./leak-trials.ts";

test("no secret of a session gets out", { concurrency: 6 }, async (t) => {
  await Promise.all(
    Object.entries(faults).map(([name, fault]) =>
      trial(
        t,
        `of a session, when Moodle answers with ${name}`,
        async (moodle, home) => {
          const { vault } = await connect(home, moodle, "session");
          const { session } = await vault.read();
          const cookie = `MoodleSession=${session?.cookies[0]?.value}`;
          moodle.addFault({ path: "/moodle/", ...fault(cookie) });
          let output = await askAll(home.env);
          moodle.clearFaults();
          output += await askAll(home.env);
          assert.match(output, /carte du ciel/);
          assertNothingLeaked(moodle, home, output);
        },
      ),
    ),
  );
});
