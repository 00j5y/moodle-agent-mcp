import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { get } from "../src/http.ts";
import {
  type FakeMoodle,
  type Fault,
  startFakeMoodle,
} from "./fake-moodle/server.ts";

let moodle: FakeMoodle;

beforeEach(async () => {
  moodle = await startFakeMoodle();
});

afterEach(() => moodle.close());

test("a request that fails is told, and never sent again by itself", async () => {
  const link = new URL(moodle.calendarUrl);
  const faults: [string, Omit<Fault, "path">][] = [
    ["network", { drop: "before" }],
    ["network", { drop: "midway" }],
    ["timeout", { delayMs: 5_000 }],
  ];
  for (const [code, fault] of faults) {
    // Only the first request fails: another one would hide it.
    moodle.addFault({ path: link.pathname, times: 1, ...fault });
    // Short for the wait only: a slow computer could take a cut for one.
    const timeoutMs = fault.delayMs && 1_000;
    await assert.rejects(get(link, { timeoutMs }), { code });
    assert.equal(moodle.requests.length, 1, JSON.stringify(fault));
    assert.equal((await get(link)).status, 200, "the next one works");
    moodle.requests.length = 0;
  }
  moodle.addFault({ path: link.pathname, times: 1, status: 503 });
  assert.equal((await get(link)).status, 503);
  assert.equal(moodle.requests.length, 1);
});
