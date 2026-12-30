import { basename } from "node:path";

/**
 * Loaded before each test file by `npm test`. Something left open, such as a
 * server, keeps a file from ending, and since Node 24 `--test-timeout` does
 * not stop it. The longest files take less than half a minute alone on a quiet
 * computer, and several times longer on a loaded one.
 */
const limitMs = Number(process.env.MOODLE_AGENT_TEST_LIMIT_MS ?? 180_000);

// The program that starts the test files loads this too, and outlives them.
if (process.env.NODE_TEST_CONTEXT) {
  setTimeout(() => {
    const open = [...new Set(process.getActiveResourcesInfo())].join(", ");
    console.error(
      `${basename(process.argv[1] ?? "")} is not over after ${limitMs / 1000} s. Still open: ${open}`,
    );
    process.exit(1);
  }, limitMs).unref();
}
