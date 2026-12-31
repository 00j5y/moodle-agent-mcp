import assert from "node:assert/strict";
import { test } from "node:test";
import { isInCache } from "../src/launch.ts";

test("what npx keeps is recognized, on Windows too", () => {
  for (const [program, isKept] of [
    ["/home/me/.npm/_npx/0a1b/node_modules/moodle-agent-mcp/cli.js", true],
    ["C:\\Users\\me\\npm-cache\\_npx\\0a1b\\node_modules\\cli.js", true],
    ["C:\\Users\\me\\_npx-tools\\dist\\cli.js", false],
    ["/home/me/moodle-agent-mcp/dist/cli.js", false],
  ] as const) {
    assert.equal(isInCache(program), isKept, program);
  }
});
