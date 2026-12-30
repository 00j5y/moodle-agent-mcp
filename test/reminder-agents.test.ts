import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent } from "./agent.ts";
import { add, age, home, moodle } from "./reminder-home.ts";
import { DAY } from "./reminders.ts";

for (const mode of ["legacy", "auto"] as const) {
  test(`agents show their reminders once, and mark deadlines as done (${mode})`, async () => {
    add("TP1", 5 * DAY);
    add("Quiz", 6 * DAY);
    /** What an agent that has just been opened gives. */
    async function open<T>(
      name: string,
      use: (agent: Agent) => Promise<T>,
    ): Promise<T> {
      const agent = await Agent.start(home.env, mode, name);
      try {
        return await use(agent);
      } finally {
        await agent.close();
      }
    }
    const titles = async (agent: Agent) => {
      const { text, isError } = await agent.call("pending_reminders");
      assert.equal(isError, false, text);
      const { reminders } = JSON.parse(text);
      return reminders.map(({ title }: { title: string }) => title);
    };

    assert.deepEqual(await open("claude-code", titles), ["TP1", "Quiz"]);
    // The same user of the same agent, on the same computer.
    assert.deepEqual(await open("claude-ai", titles), []);
    assert.deepEqual(await open("codex-mcp-client", titles), ["TP1", "Quiz"]);

    await open("claude-code", async (agent) => {
      const { text } = await agent.call("upcoming_deadlines");
      const [tp] = JSON.parse(text).deadlines;
      const unknown = await agent.call("mark_as_done", { deadline: "TP1" });
      assert.equal(unknown.isError, true);
      const marked = await agent.call("mark_as_done", { deadline: tp.id });
      assert.match(marked.text, /TP1/);
      assert.match(marked.text, /Nothing was sent to Moodle/);
    });
    const quiz = moodle.events[1];
    const tp1 = moodle.events[0];
    assert.ok(quiz && tp1);
    for (const event of [quiz, tp1]) {
      event.start = new Date(event.start.getTime() + DAY);
    }
    age();
    // For every agent: it is the user who is done with it.
    assert.deepEqual(await open("claude-code", titles), ["Quiz"]);
    assert.deepEqual(await open("codex-mcp-client", titles), ["Quiz"]);

    await open("codex-mcp-client", async (agent) => {
      const { text } = await agent.call("upcoming_deadlines");
      const { deadlines } = JSON.parse(text);
      const [tp] = deadlines.filter(({ done }: { done: boolean }) => done);
      assert.equal(tp.title, "TP1");
      const args = { deadline: tp.id, done: false };
      assert.match((await agent.call("mark_as_done", args)).text, /are back/);
      assert.deepEqual(await titles(agent), ["TP1"]);
    });
    assert.ok(moodle.requests.every(({ method }) => method === "GET"));
  });
}
