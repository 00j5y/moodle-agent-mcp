import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * What such a program says, one line at a time: that it had to wait for the
 * file, that it is now writing in it, and that this is over.
 */
type Said = "waited" | "writing" | "wrote";

/** For the programs that write in a file which others write in too. */
export class Turns {
  #since = 0;
  #isWriting = false;

  /** About to ask for the file. */
  asks(): void {
    this.#since = performance.now();
  }

  /** The file is ours. */
  enters(): void {
    say("waited", this.#lap());
  }

  /** From here on, being stopped cuts a write. */
  writes(): void {
    this.#isWriting = true;
    say("writing");
  }

  /**
   * The turn is over, with or without a write. SQLite does not queue: it asks again from time to time,
   * every 100 ms in the end, and gives up after a while. The file is left free
   * longer than it was held, and never at the same rhythm: the other program
   * could otherwise always ask at the wrong time.
   */
  async leaves(): Promise<void> {
    const ms = this.#isWriting ? this.#lap() : 0;
    if (this.#isWriting) say("wrote", ms);
    this.#isWriting = false;
    await sleep(Math.max(5, ms * (1 + Math.random())));
  }

  #lap(): number {
    const ms = performance.now() - this.#since;
    this.#since = performance.now();
    return ms;
  }
}

function say(what: Said, ms = 0): void {
  console.log(`${what} ${ms}`);
}

/** Such a program, seen from the test. */
export class Writer {
  /** The longest times it has told, in milliseconds. */
  readonly longest = { waited: 0, writing: 0, wrote: 0 };
  /** Fails when the program does, with what it wrote about it. */
  readonly ended: Promise<void>;
  readonly #child;
  readonly #says = new EventEmitter();
  #isStopped = false;
  #lastWriteMs = 0;

  constructor(script: string, args: string[]) {
    const path = join(import.meta.dirname, script);
    this.#child = spawn(process.execPath, [path, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    createInterface({ input: this.#child.stdout }).on("line", (line) => {
      const [what, ms] = line.split(" ") as [Said, string];
      this.longest[what] = Math.max(this.longest[what], Number(ms));
      if (what === "wrote") this.#lastWriteMs = Number(ms);
      this.#says.emit(what);
    });
    let errors = "";
    this.#child.stderr.setEncoding("utf8").on("data", (text) => {
      errors += text;
    });
    this.ended = once(this.#child, "close").then(([code, signal]) => {
      if (code === 0 || (this.#isStopped && signal === "SIGKILL")) return;
      const end = signal ?? `code ${code}`;
      throw new Error(`${script} ${args.at(-1)} ended with ${end}: ${errors}`);
    });
  }

  /** Waits for the next time it says this, or fails if it has ended. */
  async next(what: Said): Promise<void> {
    const ended = this.ended.then(() => {
      throw new Error(`a program ended before saying "${what}"`);
    });
    await Promise.race([once(this.#says, what), ended]);
  }

  /** Waits until it has done this part, from 0 to 1, of a write. */
  async isWriting(part: number): Promise<void> {
    await this.next("writing");
    await sleep(this.#lastWriteMs * part);
  }

  /** Stops it at once, whatever it is doing. */
  stop(): void {
    this.#isStopped = true;
    this.#child.kill("SIGKILL");
  }
}

/**
 * Starts one program for each list of arguments, and waits for `run` and for
 * their end. As soon as anything fails, or takes too long, they are all
 * stopped. Gives back the longest times they have told.
 */
export async function withWriters(
  t: TestContext,
  script: string,
  args: string[][],
  run: (writers: Writer[]) => Promise<void> = async () => {},
): Promise<Writer["longest"][]> {
  const writers = args.map((each) => new Writer(script, each));
  const stop = () => {
    for (const writer of writers) writer.stop();
  };
  t.signal.addEventListener("abort", stop);
  const ends = writers.map(({ ended }) => ended);
  try {
    await Promise.all([run(writers), ...ends]);
  } finally {
    stop();
    await Promise.allSettled(ends);
    t.signal.removeEventListener("abort", stop);
  }
  return writers.map(({ longest }) => longest);
}

/** Tells the longest times: how slow a computer out of reach is. */
export function tellLongest(t: TestContext, times: Writer["longest"][]): void {
  const longest = (what: Said) =>
    Math.round(Math.max(...times.map((each) => each[what])));
  t.diagnostic(
    `writing: ${longest("wrote")} ms at most, after waiting ${longest("waited")} ms at most for the file`,
  );
}
