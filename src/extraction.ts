import { buffer } from "node:stream/consumers";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import type { Failure } from "./apart.ts";
import type { Format } from "./formats.ts";

// Runs alone, in its own process: whatever a page or a document does to it,
// the connector goes on. Started by `apart.ts`, which also limits its time.

/** What needs more memory than this is not read. */
const MAX_MEMORY = 700_000_000;
const MAX_HEAP_MB = 400;
const WATCH_EVERY_MS = 25;
/** The connector stops it before that, unless it is no longer there. */
const MARGIN_MS = 1000;

const [, , kind = "", limitMs = ""] = process.argv;

if (isMainThread) {
  await watch();
} else {
  const read = await reader();
  parentPort?.once("message", async (data: Uint8Array) => {
    const input = Buffer.from(data.buffer, data.byteOffset, data.length);
    parentPort?.postMessage(JSON.stringify(await read(input)));
  });
}

/** Reads in another thread: this one stays free to stop it. */
async function watch(): Promise<void> {
  const answer = (text: string) => {
    process.stdout.write(text, () => process.exit());
  };
  const refuse = (refused: Failure["refused"]) => {
    answer(JSON.stringify({ refused } satisfies Failure));
  };
  const { ppid } = process;
  const end = performance.now() + Number(limitMs) + MARGIN_MS;
  setInterval(() => {
    // Nobody waits for the answer any more.
    if (process.ppid !== ppid || performance.now() > end) process.exit(1);
    if (process.memoryUsage.rss() > MAX_MEMORY) refuse("tooHeavy");
  }, WATCH_EVERY_MS);
  // Loads what it needs while the rest arrives.
  const worker = new Worker(new URL(import.meta.url), {
    argv: process.argv.slice(2),
    resourceLimits: { maxOldGenerationSizeMb: MAX_HEAP_MB },
    // What the libraries print must not mix with the answer.
    stdout: true,
    stderr: true,
  });
  worker.on("message", answer);
  worker.on("error", (error: NodeJS.ErrnoException) => {
    const isFull = error.code === "ERR_WORKER_OUT_OF_MEMORY";
    refuse(isFull ? "tooHeavy" : "damaged");
  });
  worker.postMessage(await buffer(process.stdin));
}

/** Only loads what this kind of content needs. */
async function reader(): Promise<(input: Buffer) => unknown> {
  if (kind === "moodle") {
    const { readRequest } = await import("./moodle-pages.ts");
    return readRequest;
  }
  const { extract } = await import("./document-text.ts");
  return (input) => extract(kind as Format, input);
}
