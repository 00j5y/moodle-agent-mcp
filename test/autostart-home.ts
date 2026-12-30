import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, beforeEach } from "node:test";
import { cli } from "./agent.ts";
import { ACCESS, FakeServices } from "./fake-services.ts";
import { home, moodle } from "./reminder-home.ts";
import { Systemd } from "./systemd.ts";

const isLinux = process.platform === "linux";

/** What the tests of the automatic start share. */
export const onLinux = {
  skip:
    !isLinux && "the program that starts the others cannot be imitated here",
};

export let services: FakeServices;
/** For the tests that are only on Linux: Windows cannot even run it. */
export let systemd: Systemd;

beforeEach(async () => {
  services = await FakeServices.start();
  Object.assign(home.env, services.env);
  if (isLinux) {
    systemd = new Systemd();
    systemd.give(services.env);
    Object.assign(home.env, systemd.env);
  }
  // What starts by itself does not have the variables of the terminal.
  delete home.env.MOODLE_AGENT_CALENDAR_URL;
});

afterEach(async () => {
  try {
    if (isLinux) systemd.remove();
  } finally {
    // Left open, it would keep this file of tests from ending.
    await services.close();
  }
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

/** Starts a command, whose text can be read before its end. */
export function begin(args: string[], program = cli) {
  const child = spawn(process.execPath, [program, ...args], { env: home.env });
  const begun = { said: "", code: once(child, "close").then(([code]) => code) };
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (text) => {
      begun.said += text;
    });
  }
  return begun;
}

/** The system loses what tells it to start our program at the next login. */
export function forget(): void {
  const { XDG_CONFIG_HOME = "" } = home.env;
  rmSync(join(XDG_CONFIG_HOME, "systemd"), { recursive: true });
}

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
