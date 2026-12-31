import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Home } from "./agent.ts";

/** Does something each time a folder is read, just before and just after. */
function around(
  t: TestContext,
  before: (folder: string) => void,
  after: (folder: string) => void,
): void {
  const read = fs.readdirSync as (...given: unknown[]) => unknown;
  t.mock.method(fs, "readdirSync", (folder: string, ...options: unknown[]) => {
    before(folder);
    const names = read(folder, ...options);
    after(folder);
    return names;
  });
  syncBuiltinESMExports();
}

test("what a program erases during the search of a file is left out", (t) => {
  const home = new Home();
  const at = (...names: string[]) => join(home.folder, ...names);
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    home.remove();
  });
  for (const folder of ["data", "erased"]) {
    fs.mkdirSync(at(folder));
    fs.writeFileSync(at(folder, "calendar.db"), "");
    fs.writeFileSync(at(folder, "calendar.db-journal"), "");
  }

  let refused = "";
  around(
    t,
    (folder) => {
      if (folder === refused) throw Object.assign(new Error(), { code: "EIO" });
      if (folder === at("erased")) fs.rmSync(folder, { recursive: true });
    },
    // Seen in the list, but no longer there.
    () => fs.rmSync(at("data", "calendar.db-journal"), { force: true }),
  );
  assert.deepEqual(home.files(), [at("data", "calendar.db")]);

  refused = at("data");
  assert.throws(() => home.files(), { code: "EIO" }, "the rest is said");
});
