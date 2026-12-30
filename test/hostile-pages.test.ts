import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Agent, Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { connect } from "./fake-moodle/signed-in.ts";
import { running, startedBy, until } from "./system.ts";

/** The parser needs minutes for it. */
const HOSTILE = "<ul><li>a".repeat(400_000);
const TOO_HEAVY = /took too much time or memory/;
/** For the user, whatever Moodle answers. */
const ANSWER_MS = 20_000;
/** A busy computer can take a moment. A page being read took all its time. */
const MUTE_MS = 3000;

type Way = "session" | "key";

/** What the connector says, while it is asked again and again if it is there. */
async function ask(agent: Agent, name: string, args: Record<string, unknown>) {
  const started = performance.now();
  let isOver = false;
  const answer = agent.call(name, args).finally(() => {
    isOver = true;
  });
  answer.catch(() => {});
  let mute = 0;
  while (!isOver) {
    mute = Math.max(mute, await agent.ping());
    await sleep(100);
  }
  return { ...(await answer), mute, took: performance.now() - started };
}

async function withAgent(
  way: Way,
  spoil: (moodle: FakeMoodle) => void,
  use: (agent: Agent) => Promise<void>,
): Promise<void> {
  const moodle = await startFakeMoodle();
  const home = new Home();
  spoil(moodle);
  await connect(home, moodle, way);
  const agent = await Agent.start(home.env);
  try {
    await use(agent);
  } finally {
    await agent.close();
    await moodle.close();
    home.remove();
  }
}

/** The first section, and an item of the second one. */
function partsOf(moodle: FakeMoodle, id = 14) {
  const sections = moodle.courses[0]?.sections ?? [];
  const item = sections.flatMap(({ items }) => items).find((i) => i.id === id);
  assert.ok(sections[0] && item);
  return { section: sections[0], item };
}

const inDescription = (moodle: FakeMoodle) => {
  partsOf(moodle).section.summary = HOSTILE;
};
const inCourse = { tool: "course_content", args: { course: 2 } };
/** Where the hostile page is, what opens it, and what must still be read. */
const PLACES = [
  {
    place: "a page",
    spoil: (moodle: FakeMoodle) => {
      partsOf(moodle, 15).item.html = HOSTILE;
    },
    tool: "read_course_item",
    args: { course: 2, item: 15 },
    next: { tool: "read_course_item", args: { course: 2, item: 13 } },
  },
  {
    place: "a label",
    spoil: (moodle: FakeMoodle) => {
      partsOf(moodle).item.html = HOSTILE;
    },
    ...inCourse,
    next: { tool: "course_content", args: { course: 3 } },
  },
  {
    place: "the description of a section",
    spoil: inDescription,
    ...inCourse,
    next: { tool: "course_content", args: { course: 3 } },
  },
];

/**
 * What the connector has started to read a page. Windows gives it another
 * program, for its console, that stays as long as it does.
 */
const readersOf = async (agent: Agent) =>
  (await startedBy(agent.pid)).filter((program) =>
    program.arguments.includes("extraction."),
  );

/** To wait only once. */
const TOGETHER = { concurrency: true };

for (const way of ["session", "key"] as const) {
  test(
    `a hostile page does not stop the connector (${way})`,
    TOGETHER,
    async (t) => {
      const places = PLACES.map(({ place, spoil, tool, args, next }) =>
        t.test(place, () =>
          withAgent(way, spoil, async (agent) => {
            const { text, isError, mute, took } = await ask(agent, tool, args);
            assert.ok(isError, text);
            assert.match(text, TOO_HEAVY);
            assert.ok(mute < MUTE_MS, `no answer for ${mute} ms`);
            assert.ok(took < ANSWER_MS, `an answer after ${took} ms`);
            assert.deepEqual(await readersOf(agent), []);
            const after = await agent.call(next.tool, next.args);
            assert.equal(after.isError, false, after.text);
          }),
        ),
      );
      await Promise.all(places);
    },
  );
}

/** Its reader then has the whole page, and is far from the end of it. */
const READING_MS = 1500;

test("nothing goes on reading once the connector is gone", async () => {
  await withAgent("session", inDescription, async (agent) => {
    agent.call("course_content", { course: 2 }).catch(() => {});
    let reader = 0;
    await until(async () => {
      reader = (await readersOf(agent))[0]?.pid ?? 0;
      return reader > 0;
    }, "the page being read");
    const isOver = async () =>
      !(await running("extraction.")).some(({ pid }) => pid === reader);
    await sleep(READING_MS);
    assert.equal(await isOver(), false, "it was still reading");
    process.kill(agent.pid, "SIGKILL");
    // Windows does not tell that a parent is gone: only the time ends it.
    const limitMs = process.platform === "win32" ? 15_000 : 5000;
    await until(isOver, "the end of the reading", limitMs);
  });
});
