import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/client/stdio";
import { Home } from "../agent.ts";
import { startFakeMoodle } from "../fake-moodle/server.ts";
import { connect } from "../fake-moodle/signed-in.ts";
import { withCleanup } from "../system.ts";

// Needs the npm registry, for the dependencies. Publishes nothing.
const npm = process.env.npm_execpath;
const work = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-"));
after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }));

/**
 * On Linux, only what npm needs to start a program: in the usual folders, ours
 * would find the keyring and the systemd of whoever runs the tests.
 */
function programsForNpm(): NodeJS.ProcessEnv {
  if (process.platform !== "linux") return {};
  const PATH = mkdtempSync(join(work, "programs-"));
  symlinkSync("/bin/sh", join(PATH, "sh"));
  symlinkSync(process.execPath, join(PATH, "node"));
  return { PATH };
}

test("the packed package runs with npx from an empty folder", async (t) => {
  assert.ok(npm, "run it with: npm run test:package");
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const packed = JSON.parse(
    execFileSync(
      process.execPath,
      [npm, "pack", "--json", "--silent", "--pack-destination", work],
      { cwd: root, encoding: "utf8" },
    ),
  );
  const [{ filename, files }] = packed;
  assert.deepEqual(files.map(({ path }: { path: string }) => path).sort(), [
    "LICENSE",
    "README.fr.md",
    "README.md",
    "dist/apart.js",
    "dist/autostart-files.js",
    "dist/autostart.js",
    "dist/browser.js",
    "dist/calendar-link.js",
    "dist/changes.js",
    "dist/cleaning.js",
    "dist/cli.js",
    "dist/commands.js",
    "dist/connect.js",
    "dist/connections.js",
    "dist/context.js",
    "dist/course-answers.js",
    "dist/course-model.js",
    "dist/course-page.js",
    "dist/courses.js",
    "dist/cut-notice.js",
    "dist/date-source.js",
    "dist/day-page.js",
    "dist/deliveries.js",
    "dist/destination-commands.js",
    "dist/destinations.js",
    "dist/discord.js",
    "dist/document-text.js",
    "dist/documents.js",
    "dist/engine.js",
    "dist/extraction.js",
    "dist/formats.js",
    "dist/html.js",
    "dist/http.js",
    "dist/ical.js",
    "dist/keeping.js",
    "dist/key-content.js",
    "dist/key-way.js",
    "dist/keychain.js",
    "dist/launch.js",
    "dist/mail.js",
    "dist/main.js",
    "dist/memory.js",
    "dist/messages.js",
    "dist/moodle-commands.js",
    "dist/moodle-file.js",
    "dist/moodle-key.js",
    "dist/moodle-pages.js",
    "dist/office.js",
    "dist/openbot.js",
    "dist/outbox.js",
    "dist/pace.js",
    "dist/page-reader.js",
    "dist/plain-text.js",
    "dist/post.js",
    "dist/presentation.js",
    "dist/private-file.js",
    "dist/problem.js",
    "dist/programs.js",
    "dist/prompt.js",
    "dist/reading.js",
    "dist/reminder-message.js",
    "dist/reminder-settings.js",
    "dist/reminders.js",
    "dist/server.js",
    "dist/service.js",
    "dist/session-dates.js",
    "dist/session-way.js",
    "dist/session.js",
    "dist/settings-command.js",
    "dist/settings.js",
    "dist/setup.js",
    "dist/sign-in.js",
    "dist/site.js",
    "dist/slack.js",
    "dist/spacing.js",
    "dist/startup.js",
    "dist/status.js",
    "dist/store.js",
    "dist/telegram.js",
    "dist/timezone.js",
    "dist/vault.js",
    "dist/watch.js",
    "dist/whatsapp.js",
    "dist/zip.js",
    "package.json",
  ]);

  const npx = [
    npm,
    "exec",
    "--yes",
    `--package=${join(work, filename)}`,
    "--",
    "moodle-agent-mcp",
  ];
  const home = new Home();
  const empty = mkdtempSync(join(work, "empty-"));
  const env = {
    ...home.env,
    ...programsForNpm(),
    npm_config_cache: join(work, "cache"),
  };
  const moodle = await startFakeMoodle();
  const client = new Client({ name: "test", version: "1.0.0" });
  const trial = async () => {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: npx,
        cwd: empty,
        env,
        stderr: "inherit",
      }),
    );
    const result = await client.callTool({ name: "connection_status" });
    assert.match(JSON.stringify(result.content), /Not configured/);
    // A document is read by another program of the package.
    await connect(home, moodle, "session");
    const document = await client.callTool({
      name: "read_course_item",
      arguments: { course: 2, item: 12 },
    });
    assert.match(JSON.stringify(document.content), /Séance 2 : comètes/);
    // What an agent is given is this package, not a name to look up on npm.
    const options = {
      cwd: empty,
      env: { ...getDefaultEnvironment(), ...env },
      encoding: "utf8",
    } as const;
    const told = [...npx, "connect", "openbot"];
    const { stdout: said, stderr } = spawnSync(process.execPath, told, options);
    assert.match(said + stderr, /npm can empty at any time/);
    const [, program = ""] = /Arguments:\n {4}(.+)\n/.exec(said) ?? [];
    const real = realpathSync.native(program);
    assert.ok(real.startsWith(realpathSync.native(work)), said);
    assert.doesNotMatch(said, /npx -y|-y\n/);
    const help = execFileSync(process.execPath, [program, "help"], options);
    assert.match(help, /connect/);
  };
  await withCleanup(
    trial,
    [() => client.close(), () => moodle.close(), () => home.remove()],
    (text) => t.diagnostic(text),
  );
  assert.deepEqual(readdirSync(empty), [], "leaves nothing behind");
});
