import { spawn } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Extraction } from "./extraction.ts";
import type { Format } from "./formats.ts";

/** Longer than what the program gives itself to answer with what it has. */
const TIMEOUT_MS = 20_000;
const MAX_ANSWER = 20_000_000;
// The same place whether the code runs from its sources or once compiled.
const PROGRAM = fileURLToPath(
  new URL(`./extraction${extname(import.meta.url)}`, import.meta.url),
);

let last: Promise<unknown> = Promise.resolve();

/**
 * The text of a document. Read by another process, which cannot write or
 * start anything, and is stopped when it takes too long. One at a time.
 */
export function extractText(
  data: Uint8Array,
  format: Format,
  timeoutMs = TIMEOUT_MS,
): Promise<Extraction> {
  const extraction = last.then(() => run(data, format, timeoutMs));
  last = extraction;
  return extraction;
}

function run(
  data: Uint8Array,
  format: Format,
  timeoutMs: number,
): Promise<Extraction> {
  return new Promise((resolve) => {
    const { SystemRoot } = process.env;
    const child = spawn(
      process.execPath,
      ["--permission", "--allow-fs-read=*", "--allow-worker", PROGRAM, format],
      {
        env: SystemRoot ? { SystemRoot } : {},
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ANSWER) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    // It can stop before it has read everything.
    child.stdin.on("error", () => {});
    child.stdin.end(data);
    child.on("error", () => {});
    child.on("close", (code) => {
      clearTimeout(timer);
      const answer = code === 0 ? parse(Buffer.concat(chunks)) : null;
      resolve(answer ?? { refused: timedOut ? "tooHeavy" : "damaged" });
    });
  });
}

function parse(answer: Buffer): Extraction | null {
  try {
    return JSON.parse(answer.toString()) as Extraction;
  } catch {
    return null;
  }
}
