import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { after, test } from "node:test";
import { Agent, cli, Home } from "./agent.ts";

const home = new Home();
after(() => home.remove());

// Agents in use today speak either generation of the protocol.
for (const [mode, protocol] of [
  ["legacy", "2025-11-25"],
  ["auto", "2026-07-28"],
] as const) {
  test(`an MCP client speaking ${protocol} lists and calls the tools`, async () => {
    const agent = await Agent.start(home.env, mode);
    try {
      assert.equal(agent.protocol, protocol);
      const tools = await agent.tools();
      assert.deepEqual(
        tools.map(({ name }) => name),
        [
          "connection_status",
          "upcoming_deadlines",
          "recent_changes",
          "my_courses",
          "course_content",
          "read_course_item",
          "pending_reminders",
          "mark_as_done",
        ],
      );
      // The last two note something on this computer, and erase nothing.
      for (const [index, { name, annotations }] of tools.entries()) {
        assert.equal(annotations?.readOnlyHint, index < 6, name);
        if (index >= 6) assert.equal(annotations?.destructiveHint, false, name);
      }

      const status = await agent.call("connection_status");
      assert.equal(status.isError, false);
      assert.match(
        status.text,
        /^Not configured: no Moodle site is set up yet/,
      );
      for (const [name, args] of [
        ["upcoming_deadlines", {}],
        ["recent_changes", {}],
        ["pending_reminders", {}],
        ["mark_as_done", { deadline: "0123456789ab" }],
      ] as const) {
        const { text, isError } = await agent.call(name, args);
        assert.deepEqual([text, isError], [status.text, true], name);
      }
      for (const [name, args] of [
        ["my_courses", {}],
        ["course_content", { course: 2 }],
        ["read_course_item", { course: 2, item: 11 }],
      ] as const) {
        const { text, isError } = await agent.call(name, args);
        assert.equal(isError, true);
        assert.match(text, /^Courses: no access yet.* signin$/);
      }
    } finally {
      await agent.close();
    }
  });
}

test("answers in French when asked to", async () => {
  const agent = await Agent.start({ ...home.env, MOODLE_AGENT_LANG: "fr" });
  try {
    assert.deepEqual(
      (await agent.tools()).map(({ title }) => title),
      [
        "État de la connexion",
        "Prochaines échéances",
        "Changements récents",
        "Cours",
        "Contenu d'un cours",
        "Lire un élément d'un cours",
        "Rappels en attente",
        "Marquer comme fait",
      ],
    );
    assert.match(
      (await agent.call("connection_status")).text,
      /^Non configuré : aucun site Moodle n'est encore réglé/,
    );
  } finally {
    await agent.close();
  }
});

test("stdout carries only the protocol, logs go to stderr", async (t) => {
  // The settings of whoever runs the tests are not for our server.
  const { MOODLE_AGENT_LANG: own } = process.env;
  process.env.MOODLE_AGENT_LANG = "fr";
  t.after(() => {
    if (own === undefined) delete process.env.MOODLE_AGENT_LANG;
    else process.env.MOODLE_AGENT_LANG = own;
  });
  // Loaded first in the server, it logs carelessly once everything is running.
  const noisy = `data:text/javascript,setTimeout(() => console.log("stray"), 0)`;
  const server = spawn(process.execPath, ["--import", noisy, cli], {
    env: home.env,
  });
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
