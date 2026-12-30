import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { AGENT_NAMES } from "../src/connect.ts";
import { Connections } from "../src/connections.ts";
import { messagesFor } from "../src/messages.ts";
import { readReminderSettings } from "../src/reminder-settings.ts";
import { readSettings } from "../src/settings.ts";
import { cli, Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { ACCESS, FakeServices, SECRETS } from "./fake-services.ts";
import { Keyring } from "./keyring.ts";
import { leaked } from "./leaks.ts";
import { Systemd } from "./systemd.ts";
import { inTerminal, needsTerminal } from "./terminal.ts";

let moodle: FakeMoodle;
let services: FakeServices;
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

function newHome(): Home {
  const home = new Home();
  Object.assign(home.env, services.env);
  homes.push(home);
  return home;
}

type Language = "en" | "fr";

/** What is asked, by a name of ours, in the order of a first time. */
function questionsIn(language: Language) {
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

type Name = keyof ReturnType<typeof questionsIn>;

/** One who sets everything up. A list gives its answers one after the other. */
function everything(): Partial<Record<Name, string | string[]>> {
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
async function setUp(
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
  const child = spawn(
    process.execPath,
    [program, "setup", "--lang", language, ...options],
    { env: { ...home.env, ...env }, timeout: 60_000 },
  );
  const asked: Name[] = [];
  let output = "";
  let read = 0;
  child.stdout.setEncoding("utf8").on("data", (text) => {
    output += text;
  });
  child.stderr.setEncoding("utf8").on("data", (text) => {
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
  });
  const [code] = await once(child, "close");
  return { code, output, asked };
}

/** What is kept on this computer. */
async function kept(home: Home) {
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

function secretsIn(text: string): string[] {
  return leaked([...SECRETS, ...moodle.secrets, "authtoken"], text);
}

const FIRST_TIME: Name[] = [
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

test("one command sets everything up, and can be run again", async () => {
  const home = newHome();
  const { code, output, asked } = await setUp(home, everything());
  assert.equal(code, 0, output);
  assert.deepEqual(asked, FIRST_TIME);
  const page = `${moodle.url}/calendar/export.php`;
  assert.ok(output.includes(page), "says where the link is found");
  assert.match(output, /3 dates read/);
  assert.match(output, /title.*course.*date/is, "what leaves is told");
  assert.match(output, /Done\./);
  assert.deepEqual(secretsIn(output), []);
  assert.equal(services.take().length, 1, "one test, that was asked for");

  const files = home.files().map((path) => readFileSync(path, "latin1"));
  assert.deepEqual(secretsIn(files.join("\n")), []);
  const all = await kept(home);
  assert.deepEqual(all, {
    calendar: moodle.calendarUrl,
    key: [moodle.url, moodle.key],
    telegram: ACCESS.telegram,
    reminders: {
      before: ["3d", "5h"],
      changes: false,
      quiet: { from: "22:30", to: "07:00" },
    },
    destinations: ["agents", "telegram"],
  });

  // Enter at each question changes nothing, and sends nothing.
  const enter = {
    keepCalendar: "",
    connection: "",
    keepReminders: "",
    destination: "",
    agent: "",
    autostart: "n",
  };
  const again = await setUp(home, enter, { options: [] });
  assert.equal(again.code, 0, again.output);
  assert.deepEqual(again.asked, Object.keys(enter));
  assert.match(again.output, /key: already saved/i);
  assert.match(again.output, /Already set up: telegram\./);
  assert.deepEqual(await kept(home), all);
  assert.deepEqual(services.take(), []);
});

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

test("a wrong answer is explained and asked again", async () => {
  const home = newHome();
  const { code, output, asked } = await setUp(home, {
    site: ["my school", moodle.url],
    calendar: ["http://moodle.example.org/", "", moodle.calendarUrl],
    connection: ["4", "2", "2"],
    key: ["not a key", moodle.key],
    keepReminders: ["maybe", "n"],
    before: ["soon", "2d"],
    changes: "y",
    quiet: ["night", "off"],
    destination: ["pigeon", "Telegram", ""],
    token: ["wrong", ACCESS.telegram.telegramToken],
    chat: ACCESS.telegram.telegramChat,
    test: "n",
    agent: ["pigeon", "Codex", ""],
    autostart: ["later", "n"],
  });
  assert.equal(code, 0, output);
  const count = (name: Name) => asked.filter((it) => it === name).length;
  assert.deepEqual(
    [count("site"), count("calendar"), count("connection"), count("key")],
    [2, 3, 3, 2],
  );
  assert.deepEqual(
    [count("before"), count("quiet"), count("token")],
    [2, 2, 2],
  );
  assert.deepEqual(secretsIn(output), []);
  assert.deepEqual(services.take(), [], "no test unless it is asked for");
  const { calendar, reminders, telegram } = await kept(home);
  assert.equal(calendar, moodle.calendarUrl);
  assert.deepEqual(reminders, { before: ["2d"], changes: true, quiet: null });
  assert.deepEqual(telegram, ACCESS.telegram);
});

test("a test that fails is told, and the rest goes on", async () => {
  services.trouble("telegram", { status: 503 });
  const { code, output } = await setUp(newHome(), everything());
  assert.equal(code, 0, output);
  assert.match(output, /503.*Done\./s);
});

test("an agent that cannot be connected does not stop the rest", async () => {
  const home = newHome();
  const settings = join(home.folder, ".claude.json");
  writeFileSync(settings, "{ broken");
  const { code, output, asked } = await setUp(home, {
    ...everything(),
    destination: "",
    agent: ["claude", "openbot", ""],
  });
  assert.equal(code, 0, output);
  assert.match(output, /cannot be read, so nothing was changed.*Done\./s);
  assert.equal(readFileSync(settings, "utf8"), "{ broken");
  // Agents show the reminders by themselves: there is nothing to start.
  assert.deepEqual(asked.slice(-4), ["destination", "agent", "agent", "agent"]);
});

test("leaving while an agent is being connected asks nothing more", {
  skip: process.platform === "win32" && "an agent cannot be imitated there",
}, async () => {
  const home = newHome();
  const programs = join(home.folder, "programs");
  mkdirSync(programs);
  const tool = fileURLToPath(new URL("agent-program.ts", import.meta.url));
  symlinkSync(tool, join(programs, "claude"));
  const answers = { ...everything(), destination: "", agent: ["claude", ""] };
  const { code, output, asked } = await setUp(home, answers, {
    env: {
      PATH: [programs, dirname(process.execPath)].join(delimiter),
      FAKE_AGENTS: programs,
    },
  });
  assert.equal(code, 1, output);
  assert.deepEqual(asked.slice(-2), ["agent", "connect"]);
  assert.match(output, /Stopped\. The finished steps are saved/);
  assert.doesNotMatch(output, /Nothing was saved/);
  assert.deepEqual(
    home.files().filter((path) => path.includes(".claude.json")),
    [],
  );
});

test("a keychain that locks on the way ends it: no question can help", {
  skip: process.platform !== "linux" && "no other keychain can be imitated",
}, async () => {
  const keyring = new Keyring();
  try {
    const home = newHome();
    const { code, output, asked } = await setUp(home, everything(), {
      options: [],
      env: keyring.env,
      meanwhile: (name) => name === "site" && keyring.set("locked"),
    });
    assert.equal(code, 1, output);
    assert.deepEqual(asked, ["site"]);
    assert.ok(home.isVaultEmpty());
    keyring.set("open");
    assert.deepEqual(keyring.entries, {});
  } finally {
    keyring.remove();
  }
});

test("without a keychain, a file is used after a clear yes only", {
  skip: process.platform !== "linux" && "the other systems have a keychain",
}, async () => {
  const keyring = new Keyring();
  try {
    keyring.set("absent");
    const trial = { options: [], env: keyring.env };
    const home = newHome();
    for (const keyFile of ["", "n"]) {
      const no = await setUp(home, { ...everything(), keyFile }, trial);
      assert.equal(no.code, 1);
      assert.deepEqual(no.asked, ["keyFile"], "before any secret");
      assert.match(no.output, /No keychain answers.*Stopped/s);
      assert.ok(home.isVaultEmpty());
    }
    const yes = await setUp(home, { ...everything(), keyFile: "yes" }, trial);
    assert.equal(yes.code, 0, yes.output);
    assert.notEqual(home.file("vault.key"), "");
  } finally {
    keyring.remove();
  }
});

test("everything is also asked in French", async () => {
  const { code, output, asked } = await setUp(
    newHome(),
    { ...everything(), keepReminders: "non", changes: "oui", test: "o" },
    { language: "fr" },
  );
  assert.equal(code, 0, output);
  assert.deepEqual(asked, FIRST_TIME);
  assert.match(output, /Tous les événements.*Terminé/s);
  assert.doesNotMatch(output, /\b(the|your|saved)\b/i);
});

test(
  "in a terminal, secrets are hidden and Ctrl+C stops",
  needsTerminal,
  async () => {
    const home = newHome();
    const type = (...answers: [string, string][]) =>
      inTerminal(home, ["setup", "--key-file"], ...answers);
    const { site, calendar, connection, key } = questionsIn("en");
    const [link = "", choice = ""] = [calendar, connection].map((question) =>
      question.split("\n").at(-1),
    );
    const early = await type([site, `${moodle.url}\r`], [link, "abc\x03"]);
    assert.match(early, /Stopped\./);
    assert.ok(home.isVaultEmpty());
    const late = await type(
      [site, `${moodle.url}\r`],
      [link, `${moodle.calendarUrl}\r`],
      [choice, "2\r"],
      [key, `${moodle.key}\x03`],
    );
    assert.match(late, /3 dates read.*Stopped\./s);
    assert.deepEqual(secretsIn(early + late), []);
    const { calendar: saved, key: none } = await kept(home);
    assert.deepEqual([saved, none], [moodle.calendarUrl, undefined]);
  },
);

test("run by npx, it warns before each yes that its path may go", {
  skip: process.platform === "win32" && "a link takes an administrator there",
}, async () => {
  const home = newHome();
  const program = join(home.folder, "_npx/0a1b/moodle-agent-mcp");
  mkdirSync(dirname(program), { recursive: true });
  symlinkSync(cli, program);
  const { askAutostart, inCache } = messagesFor("en", (name) => name);
  const agent = messagesFor("en", (name) => name).connectOpenBot(
    "",
    "",
    [],
    [],
  );
  const [openbot = ""] = agent.split(":");
  for (const [answers, question] of [
    [{ ...everything(), agent: "" }, askAutostart],
    [{ ...everything(), destination: "", agent: ["openbot", ""] }, openbot],
  ] satisfies [Partial<Record<Name, string | string[]>>, string][]) {
    const { code, output } = await setUp(home, answers, { program });
    assert.equal(code, 0, output);
    assert.equal(output.split(inCache).length, 2, "said once");
    assert.ok(output.indexOf(inCache) < output.indexOf(question), output);
  }
});

test("a secret given in the command is refused", async () => {
  const home = newHome();
  const output = await home.fail(["setup", moodle.calendarUrl]);
  assert.deepEqual(secretsIn(output), []);
  assert.deepEqual(home.files(), []);
});

test("reminders start by themselves after a yes, and not twice", {
  skip:
    process.platform !== "linux" &&
    "the program that starts the others cannot be imitated here",
}, async () => {
  const systemd = new Systemd();
  systemd.give(services.env);
  const trial = { env: systemd.env };
  try {
    const home = newHome();
    const answers = { ...everything(), autostart: "" };
    const { code, output, asked } = await setUp(home, answers, trial);
    assert.equal(code, 0, output);
    assert.deepEqual(asked, FIRST_TIME);
    assert.match(output, /Done: reminders leave without a window/);
    assert.match(output, /Automatic start: on, and running.*Done\./s);
    const { pid } = systemd;

    const again = await setUp(home, { ...answers, destination: "" }, trial);
    assert.equal(again.code, 0, again.output);
    assert.equal(again.asked.includes("autostart"), false, "already there");
    assert.equal(systemd.pid, pid);
    await home.run(["signout"], "", systemd.env);

    // A system that refuses does not undo the rest.
    systemd.set("absent");
    const other = newHome();
    const without = await setUp(other, answers, trial);
    assert.equal(without.code, 0, without.output);
    assert.match(without.output, /takes a session with systemd.*Done\./s);
    assert.equal(other.file("autostart.json"), "");
  } finally {
    systemd.remove();
  }
});
