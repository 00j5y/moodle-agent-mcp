import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach } from "node:test";
import { Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { ACCESS, FakeServices, type Posted, SECRETS } from "./fake-services.ts";
import { leaked } from "./leaks.ts";
import { HOUR } from "./reminders.ts";

/** What the tests of `destination` share. */
export const POSTED = Object.keys(ACCESS) as Posted[];

export let home: Home;
export let moodle: FakeMoodle;
export let services: FakeServices;

beforeEach(async () => {
  home = new Home();
  moodle = await startFakeMoodle();
  moodle.events.length = 0;
  services = await FakeServices.start();
  Object.assign(home.env, services.env, {
    MOODLE_AGENT_CALENDAR_URL: moodle.calendarUrl,
  });
});

afterEach(async () => {
  await services.close();
  await moodle.close();
  home.remove();
});

function answersFor(name: Posted): string {
  return Object.values(ACCESS[name]).join("\n");
}

export function add(name: Posted): Promise<string> {
  return home.run(["destination", "add", name, "--key-file"], answersFor(name));
}

/** What anybody who opens the files of the user would find. */
export function secretsInFiles(): string[] {
  const written = home.files().map((path) => readFileSync(path, "latin1"));
  return leaked([...SECRETS, ...moodle.secrets], written.join("\n"));
}

export function destinations(): string[] {
  return JSON.parse(readFileSync(home.file("settings.json"), "utf8"))
    .destinations;
}

export function event(summary: string, inMs: number): void {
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
