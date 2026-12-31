import assert from "node:assert/strict";
import {
  existsSync,
  linkSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { writeWhole } from "../src/private-file.ts";
import { Agent } from "./agent.ts";
import { add, home } from "./reminder-home.ts";
import { HOUR } from "./reminders.ts";

test("the settings are shown, changed, and kept for this user only", async () => {
  const usual = await home.run(["settings"]);
  assert.match(usual, /7 days, 2 days, 3 hours/);
  assert.match(usual, /Quiet hours: none\. Destinations: agents\./);
  assert.equal(home.file("settings.json"), "", "nothing to write yet");

  await home.run(["settings", "before", "3h", "10j", "45m", "3h"]);
  await home.run(["settings", "changes", "off"]);
  await home.run(["settings", "quiet", "9:00", "17:30"]);
  const all = await home.run([
    "settings",
    "destinations",
    "terminal",
    "agents",
  ]);
  assert.match(all, /10 days, 3 hours, 45 minutes/);
  assert.match(all, /from 09:00 to 17:30\. Destinations: terminal, agents\./);
  const file = home.file("settings.json");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    before: ["10d", "3h", "45m"],
    changes: false,
    quiet: { from: "09:00", to: "17:30" },
    destinations: ["terminal", "agents"],
  });
  if (process.platform !== "win32") {
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }

  await home.run(["settings", "before", "off"]);
  await home.run(["settings", "changes", "on"]);
  await home.run(["settings", "quiet", "off"]);
  const none = await home.run(["settings", "destinations", "off"]);
  assert.match(none, /Quiet hours: none\. Destinations: none/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    before: [],
    changes: true,
    quiet: null,
    destinations: [],
  });
});

test("a wrong setting is refused with a clear sentence, and changes nothing", async () => {
  await home.run(["settings", "before", "1d"]);
  const file = home.file("settings.json");
  const before = readFileSync(file, "utf8");
  const tooMany = Array.from({ length: 11 }, (_, index) => `${index + 1}d`);
  const cases: [string[], RegExp][] = [
    [["before", "5m"], /delays before a deadline were refused/],
    [["before", "61d"], /delays before a deadline were refused/],
    [["before", "0d"], /delays before a deadline were refused/],
    [["before", "3 h"], /delays before a deadline were refused/],
    [["before", ...tooMany], /10 delays at most/],
    [["changes", "maybe"], /on or off/i],
    [["quiet", "22:00"], /quiet hours were refused/i],
    [["quiet", "22:00", "22:00"], /quiet hours were refused/i],
    [["quiet", "24:00", "7:00"], /quiet hours were refused/i],
    [["destinations", "pigeon"], /agents.*terminal/i],
    [["before"], /help/],
    [["volume", "11"], /help/],
  ];
  await Promise.all(
    cases.map(async ([args, said]) => {
      const output = await home.fail(["settings", ...args]);
      assert.match(output, said, args.join(" "));
    }),
  );
  assert.equal(readFileSync(file, "utf8"), before);
});

test("a program that reads during a change never finds half a file", () => {
  const file = join(home.folder, "kept", "settings.json");
  writeWhole(file, "old");
  // Another name for the same content: what a program that reads now would see.
  const open = join(home.folder, "open");
  linkSync(file, open);
  writeWhole(file, "new");
  assert.equal(readFileSync(open, "utf8"), "old");
  assert.equal(readFileSync(file, "utf8"), "new");
  assert.deepEqual(readdirSync(dirname(file)), [basename(file)]);
});

test("a settings file edited by hand is respected, or refused as a whole", async () => {
  await home.run(["settings", "destinations", "terminal"]);
  const file = home.file("settings.json");
  add("TP1", 5 * HOUR);
  for (const [text, said] of [
    ["{", /not valid JSON/],
    ["[]", /not valid JSON/],
    ['{"befor": []}', /name that does not exist/],
    ['{"quiet": {"from": "22h", "to": "7h"}}', /quiet hours were refused/],
  ] as const) {
    writeFileSync(file, text);
    // Never another setting than the one the user believes to have.
    const [output, status, pending, deadlines] = await Promise.all([
      home.fail(["remind"]),
      home.run(["status"]),
      home.ask("pending_reminders"),
      home.ask("upcoming_deadlines"),
    ]);
    assert.match(output, said);
    assert.doesNotMatch(output, /TP1/);
    assert.match(status, said);
    assert.match(pending, said);
    assert.match(deadlines, /TP1/);
  }
  // With the mark some editors add, and what is absent left as usual.
  writeFileSync(file, '\ufeff{"destinations": ["terminal"]}');
  assert.match(await home.run(["remind"]), /TP1/);
});

test("signing out also erases the reminders and their settings", async () => {
  await home.run(["settings", "destinations", "terminal", "agents"]);
  const settings = home.file("settings.json");
  add("TP1", 5 * HOUR);
  await home.run(["remind"]);
  await home.ask("pending_reminders");
  const [{ id }] = JSON.parse(await home.ask("upcoming_deadlines")).deadlines;
  const agent = await Agent.start(home.env);
  await agent.call("mark_as_done", { deadline: id });
  await agent.close();

  const db = new DatabaseSync(home.file("calendar.db"));
  const rows = (table: string) =>
    db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n;
  const tables = ["destination", "told", "done"];
  assert.deepEqual(tables.map(rows), [2, 2, 1]);
  await home.run(["signout"]);
  assert.deepEqual(tables.map(rows), [0, 0, 0]);
  db.close();
  assert.ok(!existsSync(settings));
});
