import assert from "node:assert/strict";
import { basename } from "node:path";
import { test } from "node:test";
import { ACCESS } from "./fake-services.ts";
import {
  everything,
  FIRST_TIME,
  kept,
  moodle,
  newHome,
  secretsIn,
  setUp,
} from "./setup-home.ts";

test("leaving at any question keeps whole steps only, and it can go on", async () => {
  const nothing = await kept(newHome());
  const full = {
    calendar: moodle.calendarUrl,
    key: [moodle.url, moodle.key],
    telegram: ACCESS.telegram,
    reminders: {
      before: ["3d", "5h"],
      changes: false,
      quiet: { from: "22:30", to: "07:00" },
    },
    destinations: ["agents", "telegram"],
  };
  const leave = async (leaveAt: number) => {
    const home = newHome();
    const { code, output, asked } = await setUp(home, everything(), {
      leaveAt,
    });
    const at = `at question ${leaveAt + 1}, ${asked.at(-1)}`;
    assert.equal(code, 1, at);
    assert.deepEqual(asked, FIRST_TIME.slice(0, leaveAt + 1));
    assert.match(output, /Stopped\. The finished steps are saved/, at);
    assert.deepEqual(secretsIn(output), [], at);
    const hasCalendar = leaveAt > FIRST_TIME.indexOf("calendar");
    const hasTelegram = leaveAt > FIRST_TIME.indexOf("chat");
    const expected = {
      calendar: hasCalendar ? full.calendar : undefined,
      key: leaveAt > FIRST_TIME.indexOf("key") ? full.key : undefined,
      telegram: hasTelegram ? full.telegram : undefined,
      reminders:
        leaveAt > FIRST_TIME.indexOf("quiet")
          ? full.reminders
          : nothing.reminders,
      destinations: hasTelegram ? full.destinations : nothing.destinations,
    };
    assert.deepEqual(await kept(home), expected, at);
    if (!hasCalendar) assert.ok(home.isVaultEmpty(), `${at}: no key left`);
    const names = home.files().map((path) => basename(path));
    const usual = /^(vault\.(db|key)|calendar\.db|settings\.json)$/;
    assert.deepEqual(
      names.filter((name) => !usual.test(name)),
      [],
      at,
    );

    const rest = await setUp(home, everything());
    assert.equal(rest.code, 0, `${at}: ${rest.output}`);
    assert.equal(rest.asked.includes("keepCalendar"), hasCalendar, at);
    assert.deepEqual(await kept(home), full, at);
  };
  const places = FIRST_TIME.map((_, index) => index);
  // A few at a time: each one starts two programs.
  const workers = Array.from({ length: 3 }, async () => {
    for (;;) {
      const place = places.shift();
      if (place === undefined) return;
      await leave(place);
    }
  });
  await Promise.all(workers);
});
