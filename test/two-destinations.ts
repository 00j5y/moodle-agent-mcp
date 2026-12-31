import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach } from "node:test";
import { Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { ACCESS, FakeServices, type Trouble } from "./fake-services.ts";
import { fastClock, preloaded } from "./fast-clock.ts";
import { HOUR } from "./reminders.ts";

/** What the tests share when one destination out of two does not work. */
export const FAILS: Trouble = { status: 500 };
export const REFUSES: Trouble = { status: 404, body: { code: 10015 } };
export const BACK = /work again|fonctionnent de nouveau/;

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
  for (const name of ["discord", "slack"] as const) {
    const answers = Object.values(ACCESS[name]).join("\n");
    await home.run(["destination", "add", name, "--key-file"], answers);
  }
  add("TP1", 5 * HOUR);
});

afterEach(async () => {
  await services.close();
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

export function change(sql: string): void {
  const db = new DatabaseSync(home.file("calendar.db"));
  db.exec(sql);
  db.close();
}

/** The command left open for so many passes of 5 minutes. */
export function watch(passes: number, env = {}): Promise<string> {
  return home.run(["watch"], "", {
    NODE_OPTIONS: `${services.env.NODE_OPTIONS} ${preloaded(fastClock(passes))}`,
    ...env,
  });
}

/** How many messages reached each service, whatever it answered. */
export function received(): Record<string, number> {
  const hosts = services.take().map(({ host }) => host);
  const count = (host: string) => hosts.filter((it) => it === host).length;
  return { discord: count("discord.com"), slack: count("hooks.slack.com") };
}

export function count(text: string, part: string | RegExp): number {
  return text.split(part).length - 1;
}
