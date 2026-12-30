import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { afterEach, beforeEach, test } from "node:test";
import { messagesFor } from "../src/messages.ts";
import { explain } from "../src/status.ts";
import { Agent, cli, Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { leaked } from "./leaks.ts";

const CALENDAR = "/moodle/calendar/export_execute.php";

let moodle: FakeMoodle;
let home: Home;

beforeEach(async () => {
  moodle = await startFakeMoodle();
  home = new Home();
});

afterEach(async () => {
  await moodle.close();
  home.remove();
});

test("explains the commands in both languages", async () => {
  const english = await home.run(["--help"]);
  for (const args of [["help"], ["-h"], ["calendar", "--help"]]) {
    assert.equal(await home.run(args), english);
  }
  const french = await home.run(["help", "--lang", "fr"]);
  assert.equal(
    await home.run(["help"], "", { MOODLE_AGENT_LANG: "fr" }),
    french,
    "same as with the environment",
  );
  assert.match(english, /your AI agents/);
  assert.match(french, /tes agents IA|vos agents IA/);
  const names =
    /^ {2}(calendar|signin \[site\]|key \[site\]|status|signout)$/gm;
  for (const text of [english, french]) {
    assert.equal(text.match(names)?.length, 5);
    assert.match(text, /--key-file/);
  }
  assert.deepEqual(home.files(), [], "nothing is written");
});

test("an old Node.js gets a clear sentence, and nothing is written", async () => {
  // The modules of an old one cannot be imitated: only its number is.
  const as = (version: string) => ({
    NODE_OPTIONS: `--import=data:text/javascript,Object.defineProperty(process,'versions',{value:{node:'${version}'}})`,
  });
  for (const version of ["18.20.8", "20.19.0", "22.17.1"]) {
    for (const args of [[], ["calendar", "--key-file"], ["--help"]]) {
      const output = await home.fail(args, moodle.calendarUrl, as(version));
      assert.match(output, /needs Node\.js 22\.18 or newer/);
      assert.match(output, /a besoin de Node\.js 22\.18 ou plus récent/);
      assert.equal(output.split(version).length, 3, output);
    }
  }
  assert.deepEqual(home.files(), []);
  assert.deepEqual(moodle.requests, []);
  for (const version of ["22.18.0", "24.0.0"]) {
    assert.match(await home.run(["--help"], "", as(version)), /your AI agents/);
  }
});

test("a command that is not understood does nothing", async () => {
  for (const args of [
    ["calender"],
    ["constructor"],
    ["status", "now"],
    ["signout", "now"],
    ["signin", "https://moodle.example.org", "more"],
    ["--unknown"],
    ["calendar", "--key-file=yes"],
  ]) {
    assert.match(
      await home.fail(args),
      /not understood\. See: .*--help/,
      `${args}`,
    );
  }
  assert.deepEqual(home.files(), []);
});

test("a secret typed in the command is refused, and not repeated", async () => {
  for (const args of [
    ["calendar", moodle.calendarUrl],
    ["key", moodle.key],
    ["signin", moodle.calendarUrl],
    ["key", `${moodle.url}?token=${moodle.key}`],
  ]) {
    const output = await home.fail(args);
    assert.match(output, /must not be typed in the command/);
    assert.deepEqual(leaked([...moodle.secrets], output), []);
  }
  // Glued to an option, or taken for one, it is not repeated either.
  for (const option of [`--token=${moodle.key}`, `--${moodle.key}`]) {
    const output = await home.fail(["key", option]);
    assert.deepEqual(leaked([...moodle.secrets], output), []);
  }
  assert.deepEqual(moodle.requests, []);
  assert.deepEqual(home.files(), []);
});

test("a wrong link is not saved, a site that is down does not lose it", async () => {
  const wrong = moodle.calendarUrl.replace(/authtoken=\w{4}/, "authtoken=0000");
  for (const [input, text] of [
    ["", /Nothing was given/],
    ["  \n", /Nothing was given/],
    ["x".repeat(20_000), /far too much/],
    ["not a link", /not a valid address/],
    ["http://moodle.example.org/export.php", /must start with https/],
    [wrong, /refuses this calendar link.*first sign-in.* calendar\s*$/],
  ] as const) {
    const output = await home.fail(["calendar", "--key-file"], input);
    assert.match(output, text);
    assert.deepEqual(leaked([wrong, "authtoken"], output), []);
  }
  assert.match(await home.ask("connection_status"), /^Not configured/);
  assert.equal(home.file("vault.key"), "", "no key is left for nothing");

  moodle.addFault({ path: CALENDAR, status: 503, times: 1 });
  const saved = await home.run(["calendar", "--key-file"], moodle.calendarUrl);
  assert.match(saved, /Saved, encrypted, but not checked\. .*HTTP 503/);
  assert.match(await home.ask("connection_status"), /calendar is connected/);

  // Another wrong link does not replace the good one.
  await home.fail(["calendar"], wrong);
  assert.match(await home.ask("connection_status"), /calendar is connected/);
});

test("a Moodle key is checked, saved and followed", async () => {
  const refused = async (input: string, text: RegExp) => {
    const output = await home.fail(["key", moodle.url, "--key-file"], input);
    assert.match(output, text);
    assert.equal(home.file("vault.key"), "");
  };
  await refused("not a key", /does not look like a Moodle key/);
  await refused("0".repeat(32), /Moodle refuses this key/);
  moodle.keyAccess = "off";
  await refused(moodle.key, /does not offer access by key/);
  moodle.keyAccess = "on";
  assert.match(await home.fail(["key", "--key-file"]), /Which Moodle site\?/);

  const saved = await home.run(["key", moodle.url, "--key-file"], moodle.key);
  assert.match(saved, /Moodle accepts this key/);
  const status = await home.ask("connection_status");
  assert.match(status, /^Moodle calendar: not set/);
  assert.match(status, /Moodle key \(http.*\): active\. Last check: /);
  assert.match(status, /Moodle session: not set\. To sign in: .* signin/);
  const french = await home.ask("connection_status", {
    MOODLE_AGENT_LANG: "fr",
  });
  assert.match(french, /Clé Moodle \(http.*\) : active\. Dernier contrôle : /);

  // The site is known from now on.
  moodle.addFault({
    path: "/moodle/webservice/rest/server.php",
    status: 502,
    times: 1,
  });
  const down = await home.run(["key"], moodle.key);
  assert.match(down, /Saved, encrypted, but not checked\. .*HTTP 502/);
  assert.match(
    await home.ask("connection_status"),
    /key .*: failing\. .*HTTP 502/,
  );
});

test("no tool asks for a secret, or can receive one", async () => {
  const notSecret: Record<string, string[]> = {
    connection_status: [],
    upcoming_deadlines: ["days"],
    recent_changes: ["days"],
    my_courses: ["part"],
    course_content: ["course", "section", "part"],
    read_course_item: ["course", "item", "file", "part"],
    pending_reminders: [],
    mark_as_done: ["deadline", "done"],
  };
  const agent = await Agent.start(home.env);
  try {
    for (const { name, inputSchema } of await agent.tools()) {
      const asked = Object.keys(inputSchema.properties ?? {});
      assert.deepEqual(asked, notSecret[name], name);
    }
  } finally {
    await agent.close();
  }
});

/** Types in a real terminal, that `script` makes. */
async function inTerminal(args: string[], typed: string): Promise<string> {
  const command = [process.execPath, cli, ...args]
    .map((arg) => `'${arg}'`)
    .join(" ");
  const child = execFile("script", ["-qec", command, "/dev/null"], {
    env: { ...home.env, PATH: process.env.PATH },
  });
  let screen = "";
  let answered = false;
  child.stdout?.on("data", (text) => {
    screen += text;
    if (answered || !screen.includes("stays hidden: ")) return;
    answered = true;
    child.stdin?.write(typed);
  });
  await new Promise((done) => child.on("close", done));
  return screen;
}

test("a secret typed in a terminal is not shown", {
  skip: process.platform !== "linux" && "needs the `script` command of Linux",
}, async () => {
  const cancelled = await inTerminal(["calendar", "--key-file"], "abc\x03");
  assert.match(cancelled, /Cancelled\. Nothing was saved/);
  assert.equal(home.file("vault.key"), "");
  const typed = `${moodle.calendarUrl}\r`;
  const screen = await inTerminal(["calendar", "--key-file"], typed);
  assert.match(screen, /Paste the calendar.*3 dates read/s);
  assert.deepEqual(leaked([...moodle.secrets, "authtoken"], screen), []);
});

test("an unknown error is not quoted: it could hold a secret", () => {
  const messages = messagesFor("en", (name) => name);
  const said = explain(messages, new Error(`failed on ${moodle.calendarUrl}`));
  assert.deepEqual(leaked([...moodle.secrets, "authtoken"], said), []);
  assert.equal(said, messages.problems.unexpected(""));
});

test("every command the texts give exists", () => {
  for (const language of ["en", "fr"]) {
    const given: string[] = [];
    const { problems, help, sessionNotSet, keyNotSet } = messagesFor(
      language,
      (name) => `{{${name}}}`,
    );
    const texts = Object.values(problems).map((problem) => problem("mail"));
    for (const text of [...texts, help, sessionNotSet, keyNotSet]) {
      for (const [, name = ""] of text.matchAll(/{{(.*?)}}/g)) given.push(name);
    }
    assert.deepEqual([...new Set(given)].sort(), [
      "--help",
      language === "en" ? "<command>" : "<commande>",
      "calendar",
      "destination add mail",
      "key",
      "signin",
      "signout",
    ]);
  }
});
