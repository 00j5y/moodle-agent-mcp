import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { Agent, Home } from "./agent.ts";
import {
  type FakeMoodle,
  type Fault,
  startFakeMoodle,
} from "./fake-moodle/server.ts";
import { leaked } from "./leaks.ts";

/** Questions that go as far as a document, by each kind of page. */
const questions = {
  course_content: [{ course: 2 }],
  read_course_item: [11, 13, 15, 16].map((item) => ({ course: 2, item })),
} as Record<string, Record<string, number>[]>;

/** Calls every tool, like an agent that has just been opened. */
export async function askAll(env: NodeJS.ProcessEnv): Promise<string> {
  const agent = await Agent.start(env);
  let output = "";
  try {
    for (const { name } of await agent.tools()) {
      for (const question of questions[name] ?? [{}]) {
        output += (await agent.call(name, question)).text;
      }
    }
  } finally {
    await agent.close();
  }
  return output + agent.stderr;
}

export function assertNothingLeaked(
  moodle: FakeMoodle,
  home: Home,
  output: string,
) {
  const secrets = [...moodle.secrets, "authtoken", "wstoken="];
  assert.deepEqual(leaked(secrets, output), []);
  for (const path of home.files()) {
    assert.deepEqual(leaked(secrets, readFileSync(path)), [], path);
  }
  for (const { method, refused, connector } of moodle.requests) {
    assert.deepEqual([method, refused, connector], ["GET", false, true]);
  }
}

/** What Moodle can answer to make a secret come back. */
export const faults: Record<string, (secrets: string) => Omit<Fault, "path">> =
  {
    "an error page": (body) => ({ status: 500, body }),
    "another page": (body) => ({ status: 200, body }),
    "a redirect": (location) => ({ status: 303, headers: { location } }),
    "an error of its own": (text) => ({
      status: 200,
      body: JSON.stringify({ exception: text, errorcode: text, message: text }),
    }),
    "nothing at all": () => ({ drop: "before" }),
    "half an answer": () => ({ drop: "midway" }),
  };

/** Each with a Moodle and a computer of its own. */
export async function trial(
  t: TestContext,
  name: string,
  run: (moodle: FakeMoodle, home: Home) => Promise<void>,
): Promise<void> {
  await t.test(name, async () => {
    const moodle = await startFakeMoodle();
    const home = new Home();
    try {
      await run(moodle, home);
    } finally {
      await moodle.close();
      home.remove();
    }
  });
}
