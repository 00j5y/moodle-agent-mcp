import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { asTyped, findProgram } from "../src/launch.ts";
import { cli, Home } from "./agent.ts";

/** There, a program is not a script: only what is shown is tested. */
const withPrograms = {
  skip: process.platform === "win32" && "an agent cannot be imitated there",
};
const FILES = { claude: ".claude.json", codex: ".codex/config.toml" } as const;
type Name = keyof typeof FILES;
const NAMES = Object.keys(FILES) as Name[];

let home: Home;
let folder: string;

beforeEach(() => {
  home = new Home();
  folder = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-agents-"));
  const tool = fileURLToPath(new URL("agent-program.ts", import.meta.url));
  for (const name of NAMES) symlinkSync(tool, join(folder, name));
  home.env.FAKE_AGENTS = folder;
  home.env.PATH = [folder, dirname(process.execPath)].join(delimiter);
});

afterEach(() => {
  home.remove();
  rmSync(folder, { recursive: true, force: true });
});

const fileOf = (name: Name) => join(home.folder, ...FILES[name].split("/"));

/** Settings that an agent already had. */
function settle(name: Name): string {
  const text =
    name === "claude"
      ? JSON.stringify({
          theme: "dark",
          mcpServers: { other: { command: "x" } },
        })
      : '# mine\nmodel = "x"\n#entry {"name":"other","transport":{"command":"x"}}\n';
  mkdirSync(dirname(fileOf(name)), { recursive: true });
  writeFileSync(fileOf(name), text);
  // Other users can read it, but not the copy.
  chmodSync(fileOf(name), 0o644);
  return text;
}

const copies = () =>
  home.files().filter((path) => path.includes(".before-moodle-agent-mcp-"));

/** The entry that an agent now has for our server. */
function entryOf(name: Name) {
  const text = readFileSync(fileOf(name), "utf8");
  if (name === "claude") return JSON.parse(text).mcpServers.moodle;
  const line = text.split("\n").find((line) => line.includes('"moodle"'));
  return JSON.parse(line?.replace("#entry ", "") ?? "{}").transport;
}

const calls = () => {
  const file = join(folder, "calls");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};

test("each agent is shown its command, and nothing is changed", async () => {
  const said = await home.run(["connect"]);
  assert.match(
    said,
    /^Claude Code, in (?:a terminal|PowerShell):\n {2}claude mcp add --scope user moodle /m,
  );
  assert.match(
    said,
    /^Codex, in (?:a terminal|PowerShell):\n {2}codex mcp add moodle /m,
  );
  assert.match(said, /^OpenBot, .*Marketplace > Apps/m);
  assert.match(
    said,
    /Name: moodle\n {2}Command: .*\n {2}Arguments:\n {4}.*cli\.ts\n/,
  );
  assert.match(said, /XDG_DATA_HOME=/);
  assert.equal(calls(), "");
  assert.deepEqual(home.files(), []);
  const french = await home.run(["connect", "openbot", "--lang", "fr"]);
  assert.match(french, /^OpenBot, sur l'ordinateur qui le fait tourner/);
  assert.match(french, /MOODLE_AGENT_LANG=fr/);
  const other = await home.fail(["connect", "pigeon"]);
  assert.match(other, /not known here.*claude, codex, openbot/);
});

test("what is shown never holds the calendar link", async () => {
  const link = "https://moodle.example.org/calendar?authtoken=1234567890";
  const said = await home.run(["connect"], "", {
    MOODLE_AGENT_CALENDAR_URL: link,
    MOODLE_AGENT_TIMEZONE: "Asia/Tokyo",
  });
  assert.match(said, /MOODLE_AGENT_TIMEZONE=Asia\/Tokyo/);
  assert.doesNotMatch(said, /CALENDAR_URL|1234567890/);
});

// Not published: whoever takes the name on npm would have their code run.
test("run with npx, nothing names a package of npm", async () => {
  const npx = { npm_command: "exec" };
  const said = await home.run(["connect"], "", npx);
  const given = said.split(cli).length - 1;
  assert.equal(given, 4, "for each agent, and in the command to run next");
  assert.doesNotMatch(said, /npx|-y\b/);
  const status = await home.run(["status"], "", npx);
  assert.ok(status.includes(`${asTyped(["node", cli])} setup`), status);
  assert.doesNotMatch(status, /npx/);
});

for (const name of NAMES) {
  test(
    `${name}: run with npx, it is given this program`,
    withPrograms,
    async () => {
      settle(name);
      await home.run(["connect", name], "y\n", { npm_command: "exec" });
      const { command, args } = entryOf(name);
      assert.deepEqual([command, args], [process.execPath, [cli]]);
    },
  );
}

for (const name of NAMES) {
  test(
    `${name}: a clear yes adds one entry, after a copy`,
    withPrograms,
    async () => {
      const before = settle(name);
      for (const answer of ["", "n\n", "\n"]) {
        const { output } = await home.try(["connect", name], { input: answer });
        assert.match(output, /Nothing was changed|Cancelled/);
        assert.equal(readFileSync(fileOf(name), "utf8"), before);
        assert.deepEqual(copies(), []);
      }
      const odd = { XDG_DATA_HOME: join(home.folder, "l'été $HOME") };
      const said = await home.run(["connect", name], "maybe\ny\n", odd);
      assert.ok(said.includes(fileOf(name)), "the file is named first");
      assert.match(said, /is connected\. Open a new conversation/);
      const { command, args, env } = entryOf(name);
      assert.deepEqual([command, args], [process.execPath, [cli]]);
      assert.deepEqual(env, {
        XDG_CONFIG_HOME: home.env.XDG_CONFIG_HOME,
        ...odd,
      });
      const [copy = "", ...others] = copies();
      assert.deepEqual(others, []);
      assert.ok(said.includes(copy));
      assert.equal(readFileSync(copy, "utf8"), before);
      assert.equal(statSync(copy).mode & 0o077, 0, "for this user only");
      const after = readFileSync(fileOf(name), "utf8");
      assert.match(after, /other/, "the other settings stay");
      assert.match(after, name === "claude" ? /dark/ : /^# mine\nmodel/);

      const again = await home.run(["connect", name], "", odd);
      assert.match(again, /already connected/);
      // The same name, with something else behind.
      const another = await home.fail(["connect", name], "y\n");
      assert.match(another, /already has a server named "moodle"/);
      const removal = {
        claude: "claude mcp remove --scope user moodle",
        codex: "codex mcp remove moodle",
      };
      assert.ok(another.includes(removal[name]));
      assert.equal(readFileSync(fileOf(name), "utf8"), after);
      assert.equal(copies().length, 1);
    },
  );

  test(
    `${name}: without settings, or in another folder`,
    withPrograms,
    async () => {
      const elsewhere = join(home.folder, "réglages à moi");
      mkdirSync(elsewhere);
      const env = { CLAUDE_CONFIG_DIR: elsewhere, CODEX_HOME: elsewhere };
      const said = await home.run(["connect", name], "y\n", env);
      assert.ok(said.includes(join(elsewhere, basename(FILES[name]))));
      assert.match(said, /is connected/);
      assert.equal(existsSync(fileOf(name)), false);
      assert.deepEqual(copies(), [], "there was nothing to copy");
    },
  );

  test(
    `${name}: a refusal is told, and leaves the settings`,
    withPrograms,
    async () => {
      const before = settle(name);
      writeFileSync(join(folder, "refusing"), "");
      const said = await home.fail(["connect", name], "y\n");
      assert.match(said, /did not do what was asked/);
      assert.doesNotMatch(said, /SECRET-OF-THE-AGENT/);
      assert.equal(readFileSync(fileOf(name), "utf8"), before);
      assert.deepEqual(copies(), []);
      if (name === "codex") {
        // Without its answer, nobody knows what would be replaced.
        assert.doesNotMatch(calls(), /"add"/);
      }
    },
  );

  test(`${name}: not found, its command is left to the user`, async () => {
    // Beside Node.js, there can be the true one.
    const said = await home.run(["connect", name], "", { PATH: "/nowhere" });
    assert.match(said, /not found from here.*nothing was changed/);
    assert.match(said, new RegExp(`^ {2}${name} mcp add `, "m"));
    assert.deepEqual(home.files(), []);
  });
}

test(
  "an agent that says yes and does nothing is not believed",
  withPrograms,
  async () => {
    writeFileSync(join(folder, "idle"), "");
    const said = await home.fail(["connect", "claude"], "y\n");
    assert.match(said, /did not do what was asked/);
  },
);

test(
  "a failure after a change is told, with where the copy is",
  withPrograms,
  async () => {
    const before = settle("claude");
    writeFileSync(join(folder, "failing"), "");
    const said = await home.fail(["connect", "claude"], "y\n");
    assert.match(said, /did not do what was asked/);
    const [copy = ""] = copies();
    assert.equal(readFileSync(copy, "utf8"), before);
    assert.ok(said.includes(copy));
  },
);

test(
  "only the Node.js that runs is given, and by a lasting path",
  withPrograms,
  async () => {
    const command = async () =>
      /Command: (.*)/.exec(await home.run(["connect", "openbot"]))?.[1];
    const path = home.env.PATH;
    const first = join(home.folder, "bin");
    mkdirSync(first);
    symlinkSync("/bin/sh", join(first, "node"));
    home.env.PATH = [first, path].join(delimiter);
    assert.equal(await command(), process.execPath);
    rmSync(join(first, "node"));
    symlinkSync(process.execPath, join(first, "node"));
    assert.equal(await command(), join(first, "node"));
  },
);

test(
  "a program of the current folder is not taken for an agent",
  withPrograms,
  () => {
    const here = relative(process.cwd(), folder);
    for (const path of [here, `:${here}`, `${here}:/nowhere`]) {
      assert.equal(findProgram("claude", { PATH: path }), null, path);
    }
    const both = findProgram("claude", { PATH: `${here}:${folder}` });
    assert.equal(both, join(folder, "claude"));
  },
);

test(
  "settings that cannot be read are left as they are",
  withPrograms,
  async () => {
    settle("claude");
    writeFileSync(fileOf("claude"), "{ broken");
    const said = await home.fail(["connect", "claude"], "y\n");
    assert.match(said, /cannot be read, so nothing was changed/);
    assert.equal(readFileSync(fileOf("claude"), "utf8"), "{ broken");
    assert.equal(calls(), "");
  },
);

test("a command that is shown reads the same in a shell", withPrograms, () => {
  const words = ["a b", "l'été", "$HOME", '"x"', "--", "a\\b", "`id`", "", "~"];
  const print = `process.stdout.write(JSON.stringify(process.argv.slice(1)))`;
  const typed = asTyped([process.execPath, "-e", print, "--", ...words]);
  const read = execFileSync("/bin/sh", ["-c", typed], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(read), words);
});

test("a command that is shown reads the same in PowerShell", () => {
  for (const [word, typed] of [
    ["C:\\node.exe", "C:\\node.exe"],
    ["C:\\Élodie M\\node.exe", "'C:\\Élodie M\\node.exe'"],
    ["--", "'--'"],
    ["", "''"],
    // Bare, it makes a list of what is around it.
    [",", "','"],
    ["$HOME", "'$HOME'"],
    ["$(id)", "'$(id)'"],
    ["a`nb", "'a`nb'"],
    ["%PATH%", "'%PATH%'"],
    ["l'été", "'l''été'"],
    // It takes a curly quote for a straight one.
    ["l\u2019été", "'l\u2019\u2019été'"],
  ] as const) {
    assert.equal(asTyped([word], "win32"), typed);
  }
});

test(
  "a command to run next can be copied, wherever this program is",
  withPrograms,
  async () => {
    const odd = join(
      home.folder,
      "l'été $HOME $(touch pwned) `touch pwned` %d",
    );
    mkdirSync(odd);
    const program = join(odd, "cli.ts");
    symlinkSync(cli, program);
    const say = (file: string, args: string[]) =>
      execFileSync(file, args, {
        encoding: "utf8",
        cwd: home.folder,
        env: home.env,
      });
    const status = say(process.execPath, [program, "status"]);
    const [, typed = ""] = /: (node .*) setup$/m.exec(status) ?? [];
    assert.match(say("/bin/sh", ["-c", `${typed} help`]), /connect/, status);
    assert.equal(home.file("pwned"), "");
  },
);
