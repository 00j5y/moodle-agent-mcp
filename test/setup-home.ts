import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, beforeEach } from "node:test";
import { AGENT_NAMES } from "../src/connect.ts";
import { Connections } from "../src/connections.ts";
import { messagesFor } from "../src/messages.ts";
import { readReminderSettings } from "../src/reminder-settings.ts";
import { readSettings } from "../src/settings.ts";
import { cli, Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { ACCESS, FakeServices, SECRETS } from "./fake-services.ts";
import { leaked } from "./leaks.ts";

/** One who answers the questions of `setup`, for the files that try it. */

export let moodle: FakeMoodle;
export let services: FakeServices;
let homes: Home[];

beforeEach(async () => {
  moodle = await startFakeMoodle();
  services = await FakeServices.start();
  homes = [];
});

afterEach(async () => {
  await services.close();
  await moodle.close();
  for (const home of homes) home.remove();
});

export function newHome(): Home {
  const home = new Home();
  Object.assign(home.env, services.env);
  homes.push(home);
  return home;
}

type Language = "en" | "fr";

/** What is asked, by a name of ours, in the order of a first time. */
export function questionsIn(language: Language) {
  const messages = messagesFor(language, (name) => name);
  const { askField, askDestination, askAgent, askKeepCalendar } = messages;
  const { askConnect } = messages;

  return {
    keepCalendar: askKeepCalendar(moodle.url),
    site: messages.askSite,
    calendar: messages.askCalendar,
    connection: messages.askConnection,
    key: messages.askKey,
    keepReminders: messages.askKeepReminders,
    before: messages.askBefore,
    changes: messages.askChanges,
    quiet: messages.askQuiet,
    token: askField("telegramToken", false),
    chat: askField("telegramChat", true),
    test: messages.askTest,
    keyFile: messages.askKeyFile,
    // Before the next one, that is only the last line of it.
    agent: askAgent(AGENT_NAMES.join(", ")),
    // Its beginning depends on what is already there: found by its end.
    destination: askDestination("", "").split("\n").at(-1) ?? "",
    autostart: messages.askAutostart,
    // Its end only: the file of the agent is in the home of each test.
    connect: askConnect("\n").split("\n").at(-1) ?? "",
  };
}

export type Name = keyof ReturnType<typeof questionsIn>;

/** One who sets everything up. A list gives its answers one after the other. */
export function everything(): Partial<Record<Name, string | string[]>> {
  return {
    keepCalendar: "",
    site: moodle.url,
    calendar: moodle.calendarUrl,
    connection: "2",
    key: moodle.key,
    keepReminders: "n",
    before: "3d, 5h",
    changes: "no",
    quiet: "22:30 7:00",
    destination: ["telegram", ""],
    token: ACCESS.telegram.telegramToken,
    chat: ACCESS.telegram.telegramChat,
    test: "y",
    agent: ["openbot", ""],
    autostart: "n",
  };
}

interface Conversation {
  code: number;
  output: string;
  asked: Name[];
}

/** Answers each question once it is asked. Leaves at the one that is given. */
export async function setUp(
  home: Home,
  answers: Partial<Record<Name, string | string[]>>,
  {
    leaveAt = Number.POSITIVE_INFINITY,
    options = ["--key-file"],
    language = "en" as Language,
    env = {},
    program = cli,
    // Before each answer.
    meanwhile = (_name: Name) => {},
  } = {},
): Promise<Conversation> {
  const questions = Object.entries(questionsIn(language)) as [Name, string][];
  const left = structuredClone(answers);
  const command = [program, "setup", "--lang", language, ...options];
  // As on a screen, all it says goes the same way: read from two of them, its
  // answers and its questions could change places. Windows has no such shell.
  const [first, given] =
    process.platform === "win32"
      ? [process.execPath, command]
      : [
          "/bin/sh",
          ["-c", 'exec "$0" "$@" 2>&1', process.execPath, ...command],
        ];
  const child = spawn(first, given, {
    env: { ...home.env, ...env },
    timeout: 60_000,
  });
  const asked: Name[] = [];
  let output = "";
  let read = 0;
  const hear = (text: string) => {
    output += text;
    for (;;) {
      const next = questions
        .map(([name, question]) => ({
          name,
          end: output.indexOf(`${question}\n`, read) + question.length + 1,
          isAsked: output.includes(`${question}\n`, read),
        }))
        .filter(({ isAsked }) => isAsked)
        .sort((a, b) => a.end - b.end)[0];
      if (!next) return;
      read = next.end;
      asked.push(next.name);
      meanwhile(next.name);
      const known = left[next.name];
      const answer = Array.isArray(known) ? known.shift() : known;
      if (asked.length > leaveAt || answer === undefined) child.stdin.end();
      else child.stdin.write(`${answer}\n`);
    }
  };
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", hear);
  }
  const [code] = await once(child, "close");
  return { code, output, asked };
}

/** What is kept on this computer. */
export async function kept(home: Home) {
  const settings = readSettings(home.env);
  const { before, changes, quiet, destinations } = readReminderSettings(
    settings.settingsFile,
  );
  const secrets = await new Connections(settings).vault.read();
  return {
    calendar: secrets.calendar,
    key: secrets.key && [secrets.key.site, secrets.key.token],
    telegram: secrets.destinations?.telegram,
    reminders: { before, changes, quiet },
    destinations,
  };
}

export function secretsIn(text: string): string[] {
  return leaked([...SECRETS, ...moodle.secrets, "authtoken"], text);
}

export const FIRST_TIME: Name[] = [
  "site",
  "calendar",
  "connection",
  "key",
  "keepReminders",
  "before",
  "changes",
  "quiet",
  "destination",
  "token",
  "chat",
  "test",
  "destination",
  "agent",
  "agent",
  "autostart",
];
