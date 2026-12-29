import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

async function askStatus(
  mode: "legacy" | "auto",
  env: Record<string, string> = {},
) {
  const client = new Client(
    { name: "test", version: "1.0.0" },
    { versionNegotiation: { mode } },
  );
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cli],
      env,
      stderr: "ignore",
    }),
  );
  try {
    const { tools } = await client.listTools();
    const result = await client.callTool({ name: "connection_status" });
    return { tools, result, protocol: client.getNegotiatedProtocolVersion() };
  } finally {
    await client.close();
  }
}

// Agents in use today speak either generation of the protocol.
for (const [mode, protocol] of [
  ["legacy", "2025-11-25"],
  ["auto", "2026-07-28"],
] as const) {
  test(`an MCP client speaking ${protocol} lists and calls the tool`, async () => {
    const answer = await askStatus(mode);
    assert.equal(answer.protocol, protocol);
    assert.deepEqual(
      answer.tools.map(({ name }) => name),
      ["connection_status"],
    );
    assert.equal(answer.tools[0]?.annotations?.readOnlyHint, true);
    assert.ok(!answer.result.isError);
    assert.deepEqual(answer.result.content, [
      { type: "text", text: "Not configured: no Moodle site is set up yet." },
    ]);
  });
}

test("answers in French when asked to", async () => {
  const { tools, result } = await askStatus("legacy", {
    MOODLE_AGENT_LANG: "fr",
  });
  assert.equal(tools[0]?.title, "État de la connexion");
  assert.deepEqual(result.content, [
    {
      type: "text",
      text: "Non configuré : aucun site Moodle n'est encore réglé.",
    },
  ]);
});

test("stdout carries only the protocol, logs go to stderr", async () => {
  // Loaded first in the server, it logs carelessly once everything is running.
  const noisy = `data:text/javascript,setTimeout(() => console.log("stray"), 0)`;
  const server = spawn(process.execPath, ["--import", noisy, cli]);
  const output = Promise.all([text(server.stdout), text(server.stderr)]);
  const exit = once(server, "exit");

  const send = (message: object) =>
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  send({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    },
  });
  await once(server.stdout, "data");
  server.stdin.write("this is not JSON\n");
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/list" });
  await once(server.stdout, "data");
  server.stdin.end();

  const [code] = await exit;
  const [stdout, stderr] = await output;
  assert.equal(code, 0, "closing stdin stops the server cleanly");
  const answers = stdout
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(answers.every(({ jsonrpc }) => jsonrpc === "2.0"));
  assert.ok(answers.some(({ id }) => id === 1));
  assert.ok(answers.some(({ id }) => id === 2));
  assert.match(stderr, /MCP server ready/);
  assert.match(stderr, /stray/);
});
