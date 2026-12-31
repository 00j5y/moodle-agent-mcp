import { spawn } from "node:child_process";
import { extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Problem } from "./problem.ts";

// The same place whether the code runs from its sources or once compiled.
const PROGRAM = fileURLToPath(
  new URL(`./extraction${extname(import.meta.url)}`, import.meta.url),
);

export type Failure = { refused: "tooHeavy" | "damaged" };

/**
 * Reads what comes from Moodle in another process, one thing at a time: a
 * page or a document made to exhaust its reader never stops the connector.
 *
 * That process is started without the right to write a file, to use SQLite,
 * to start a program, or to read outside of this package and its libraries.
 * This is a second barrier, against a flaw in one of the libraries, and Node
 * does not make it complete:
 * - Node 22 and 24 leave it the network. Node 26 does not;
 * - the first versions of Node 22 let it change the dates of a file;
 * - code that already runs there could get out of these limits, by starting
 *   a thread of its own.
 */
export class Apart {
  readonly #maxAnswer: number;
  readonly #program: string;
  #last: Promise<unknown> = Promise.resolve();

  /** Beyond `maxAnswer` bytes, an answer is "tooHeavy". */
  constructor(maxAnswer: number, program = PROGRAM) {
    this.#maxAnswer = maxAnswer;
    this.#program = program;
  }

  /** `limitMs` does not count the time spent waiting for its turn. */
  read<T>(
    kind: string,
    input: Uint8Array | string,
    limitMs: number,
  ): Promise<T | Failure> {
    const answer = this.#last.then(() => this.#run<T>(kind, input, limitMs));
    // One that failed says nothing about the next one.
    this.#last = answer.catch(() => {});
    return answer;
  }

  #run<T>(
    kind: string,
    input: Uint8Array | string,
    limitMs: number,
  ): Promise<T | Failure> {
    return new Promise((resolve, reject) => {
      const { SystemRoot } = process.env;
      const child = spawn(
        process.execPath,
        [...RIGHTS, this.#program, kind, `${limitMs}`],
        {
          env: SystemRoot ? { SystemRoot } : {},
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        },
      );
      child.on("error", (error: NodeJS.ErrnoException) => {
        if (child.pid === undefined) {
          reject(new Problem("cannotStart", error.code));
        }
      });
      // Without a free file descriptor, it does not even have its streams.
      if (child.pid === undefined) return;
      let isTooHeavy = false;
      const stop = () => {
        isTooHeavy = true;
        child.kill("SIGKILL");
      };
      const timer = setTimeout(stop, limitMs);
      const chunks: Buffer[] = [];
      let size = 0;
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > this.#maxAnswer) stop();
        else chunks.push(chunk);
      });
      // It can stop before it has read everything.
      child.stdin.on("error", () => {});
      child.stdin.end(input);
      child.on("close", (code) => {
        clearTimeout(timer);
        const answer = code === 0 ? parse<T>(Buffer.concat(chunks)) : null;
        resolve(answer ?? { refused: isTooHeavy ? "tooHeavy" : "damaged" });
      });
    });
  }
}

/** Known from the start: finding them later would take a file descriptor. */
const RIGHTS = rights();

function rights(): string[] {
  const library = fileURLToPath(import.meta.resolve("unpdf")).split(sep);
  const libraries = library.slice(0, library.indexOf("node_modules") + 1);
  const readable = [fileURLToPath(new URL("..", import.meta.url))];
  if (libraries.length > 0) readable.push(libraries.join(sep) + sep);
  return [
    "--permission",
    ...readable.map((folder) => `--allow-fs-read=${folder}`),
    // To watch what the reading costs, and stop it.
    "--allow-worker",
    // It would write files whatever the permissions, on Node 22 and 24.
    "--no-experimental-sqlite",
  ];
}

function parse<T>(answer: Buffer): T | null {
  try {
    return JSON.parse(answer.toString()) as T;
  } catch {
    return null;
  }
}
