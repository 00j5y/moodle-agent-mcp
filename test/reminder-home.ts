import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach } from "node:test";
import { Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { HOUR } from "./reminders.ts";

/** What the tests of the reminders share: each has a computer of its own. */
export let home: Home;
export let moodle: FakeMoodle;

beforeEach(async () => {
  home = new Home();
  moodle = await startFakeMoodle();
  moodle.events.length = 0;
  home.env.MOODLE_AGENT_CALENDAR_URL = moodle.calendarUrl;
});

afterEach(async () => {
  await moodle.close();
  home.remove();
});

export function add(summary: string, inMs: number): void {
  moodle.events.push({
    id: moodle.events.length + 1,
    summary,
    description: "",
    start: new Date(Date.now() + inMs),
    modified: new Date(),
  });
}

/** As if the last reading was old enough for another one. */
export function age(): void {
  const db = new DatabaseSync(home.file("calendar.db"));
  db.exec(`UPDATE calendar SET attempted_at = attempted_at - ${HOUR}`);
  db.close();
}

export function count(text: string, part: string): number {
  return text.split(part).length - 1;
}
