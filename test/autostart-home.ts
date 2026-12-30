import assert from "node:assert/strict";
import { basename } from "node:path";
import { afterEach, beforeEach } from "node:test";
import { ACCESS, FakeServices } from "./fake-services.ts";
import { home, moodle } from "./reminder-home.ts";
import { Systemd } from "./systemd.ts";

/** What the tests of the automatic start share. */
export const onLinux = {
  skip:
    process.platform !== "linux" &&
    "the program that starts the others cannot be imitated here",
};

export let services: FakeServices;
export let systemd: Systemd;

beforeEach(async () => {
  services = await FakeServices.start();
  systemd = new Systemd();
  systemd.give(services.env);
  Object.assign(home.env, services.env, systemd.env);
  // What starts by itself does not have the variables of the terminal.
  delete home.env.MOODLE_AGENT_CALENDAR_URL;
});

afterEach(async () => {
  systemd.remove();
  await services.close();
});

export const connected = () =>
  home.run(["calendar", "--key-file"], moodle.calendarUrl);

/** A calendar, and Telegram to receive the reminders. */
export async function ready(): Promise<void> {
  await connected();
  const { telegramToken, telegramChat } = ACCESS.telegram;
  await home.run(
    ["destination", "add", "telegram"],
    `${telegramToken}\n${telegramChat}\n`,
  );
}

export const on = () => home.run(["autostart", "on"]);
export const off = () => home.run(["autostart", "off"]);
export const status = () => home.run(["status"]);

/** The files that belong to the automatic start. */
export const files = () =>
  home
    .files()
    .map((path) => basename(path))
    .filter((name) => /autostart|service/.test(name))
    .sort();

export const isThere = (pid: number) => {
  try {
    return pid > 0 && process.kill(pid, 0);
  } catch {
    return false;
  }
};

export function assertNothingLeft(at = ""): void {
  assert.deepEqual(files(), [], at);
  assert.equal(systemd.isEnabled, false, at);
  assert.equal(isThere(systemd.pid), false, at);
}
