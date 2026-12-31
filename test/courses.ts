import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach } from "node:test";
import type { Connections } from "../src/connections.ts";
import { Courses } from "../src/courses.ts";
import { Pace } from "../src/pace.ts";
import type { ProblemCode } from "../src/problem.ts";
import { Home } from "./agent.ts";
import type { FakeItem } from "./fake-moodle/data.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { connect } from "./fake-moodle/signed-in.ts";

/** What the tests of the courses share: each test has a Moodle of its own. */
export const WAYS = ["session", "key"] as const;

export let moodle: FakeMoodle;
export let homes: Home[];
/** Another site. Nothing must ever reach it. */
let elsewhere: Server;
export let elsewhereUrl: string;
let reachedElsewhere: number;

beforeEach(async () => {
  moodle = await startFakeMoodle();
  homes = [];
  reachedElsewhere = 0;
  elsewhere = createServer((_req, res) => {
    reachedElsewhere += 1;
    res.end("elsewhere");
  }).listen(0, "127.0.0.1");
  await once(elsewhere, "listening");
  const { port } = elsewhere.address() as AddressInfo;
  elsewhereUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  // Whatever the test: nothing but reading, and only on this Moodle.
  const wrong = moodle.requests.filter(
    ({ method, refused, connector }) =>
      connector && (method !== "GET" || refused),
  );
  assert.deepEqual(wrong, []);
  assert.equal(reachedElsewhere, 0, "a request went to another site");
  elsewhere.close();
  await moodle.close();
  for (const home of homes) home.remove();
});

/** An agent of a computer that is only connected in these ways. */
export async function agent(...ways: ("session" | "key")[]) {
  const home = new Home();
  homes.push(home);
  const connections = await connect(home, moodle, ...ways);
  return { connections, courses: coursesOf(home, connections) };
}

export function coursesOf(home: Home, connections: Connections): Courses {
  return new Courses(connections, new Pace(join(home.folder, "pace.db"), 0));
}

export function sent(): string[] {
  return moodle.requests
    .filter(({ connector }) => connector)
    .map(({ path }) => path);
}

export const fails = (promise: Promise<unknown>, code: ProblemCode) =>
  assert.rejects(promise, { code });

export function item(id: number): FakeItem {
  const found = moodle.courses
    .flatMap(({ sections }) => sections)
    .flatMap(({ items }) => items)
    .find((item) => item.id === id);
  assert.ok(found);
  return found;
}
