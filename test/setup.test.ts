import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { messagesFor } from "../src/messages.ts";
import { cli } from "./agent.ts";
import { ACCESS } from "./fake-services.ts";
import { Keyring } from "./keyring.ts";
import {
  everything,
  FIRST_TIME,
  kept,
  moodle,
  type Name,
  newHome,
  questionsIn,
  secretsIn,
  services,
  setUp,
} from "./setup-home.ts";
import { Systemd } from "./systemd.ts";
import { inTerminal, needsTerminal } from "./terminal.ts";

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
