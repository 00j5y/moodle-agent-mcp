import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

// Needs the npm registry, for the dependencies. Publishes nothing.
const npm = process.env.npm_execpath;
const work = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-"));
after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }));

test("the packed package runs with npx from an empty folder", async () => {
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
    "dist/browser.js",
    "dist/calendar-link.js",
    "dist/changes.js",
    "dist/cli.js",
    "dist/commands.js",
    "dist/connections.js",
    "dist/http.js",
    "dist/ical.js",
    "dist/keychain.js",
    "dist/messages.js",
    "dist/moodle-key.js",
    "dist/presentation.js",
    "dist/private-file.js",
    "dist/problem.js",
    "dist/programs.js",
    "dist/reading.js",
    "dist/server.js",
    "dist/session.js",
    "dist/settings.js",
    "dist/sign-in.js",
    "dist/site.js",
    "dist/spacing.js",
    "dist/status.js",
    "dist/store.js",
    "dist/timezone.js",
    "dist/vault.js",
    "package.json",
  ]);

  const empty = mkdtempSync(join(work, "empty-"));
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        npm,
        "exec",
        "--yes",
        `--package=${join(work, filename)}`,
        "--",
        "moodle-agent-mcp",
      ],
      cwd: empty,
      env: { npm_config_cache: join(work, "cache") },
      stderr: "inherit",
    }),
  );
  try {
    const result = await client.callTool({ name: "connection_status" });
    assert.match(JSON.stringify(result.content), /Not configured/);
  } finally {
    await client.close();
  }
  assert.deepEqual(readdirSync(empty), [], "leaves nothing behind");
});
