import { createInterface, type Interface } from "node:readline";
import { Writable } from "node:stream";
import { Problem } from "./problem.ts";

const MAX_INPUT = 10_000;

export interface Question {
  text: string;
  /** Whether others may see the answer on the screen. */
  isShown?: boolean;
  /** Gives the answer in the form to keep. Null when it cannot be right. */
  accept(answer: string): string | null;
  /** What is wrong with it then. */
  refusal: Problem;
}

/** Gives one answer. Throws `cancelled` when the user has no more to give. */
type NextAnswer = (question: string, isShown: boolean) => Promise<string>;

/** Asks the user for what a command needs. */
export interface Asker {
  /** Without showing it on the screen. */
  secret(question: string): Promise<string>;
  /** Asks again for what is refused, once `explain` has told why. */
  each(
    questions: Question[],
    explain: (refusal: Problem) => void,
  ): Promise<string[]>;
}

/**
 * For a command alone: from the keyboard, or from standard input, given whole.
 * There, each line answers a question, and a refusal ends it all.
 */
export const alone: Asker = {
  async secret(question) {
    return checked(
      process.stdin.isTTY
        ? await askTerminal(question, false)
        : await readInput(),
    );
  },
  async each(questions, explain) {
    if (process.stdin.isTTY) return askEach(questions, explain, askTerminal);
    const given = await readInput();
    checked(given);
    const lines = given.trimEnd().split(/\r?\n/);
    if (lines.length > questions.length) throw new Problem("secretMissing");
    const stop = (refusal: Problem) => {
      throw refusal;
    };
    return askEach(questions, stop, async () => lines.shift() ?? "");
  },
};

/** An empty answer is the one that the question shows in capitals. */
export async function agrees(
  ask: Asker,
  text: string,
  usual: boolean,
  explain: (refusal: Problem) => void,
): Promise<boolean> {
  const accept = (answer: string) =>
    /^(y|yes|o|oui|n|no|non)?$/i.test(answer) ? answer : null;
  const refusal = new Problem("badAnswer");
  const [answer = ""] = await ask.each(
    [{ text, isShown: true, accept, refusal }],
    explain,
  );
  return answer === "" ? usual : !/^n/i.test(answer);
}

/** For a command that asks many questions, some of them after a refusal. */
export class Interview implements Asker {
  /** How many answers were given. */
  answers = 0;
  readonly #lines: Interface | null;
  readonly #next: NextAnswer;

  constructor() {
    if (process.stdin.isTTY) {
      this.#lines = null;
      this.#next = askTerminal;
      return;
    }
    this.#lines = createInterface({ input: process.stdin });
    const lines = this.#lines[Symbol.asyncIterator]();
    this.#next = async (question) => {
      process.stderr.write(`${question}\n`);
      const { value, done } = await lines.next();
      if (done) throw new Problem("cancelled");
      return value;
    };
  }

  async secret(question: string): Promise<string> {
    return checked(await this.#answer(question, false));
  }

  each(
    questions: Question[],
    explain: (refusal: Problem) => void,
  ): Promise<string[]> {
    return askEach(questions, explain, (question, isShown) =>
      this.#answer(question, isShown),
    );
  }

  close(): void {
    this.#lines?.close();
  }

  async #answer(question: string, isShown: boolean): Promise<string> {
    const answer = await this.#next(question, isShown);
    this.answers++;
    return answer;
  }
}

async function askEach(
  questions: Question[],
  explain: (refusal: Problem) => void,
  next: NextAnswer,
): Promise<string[]> {
  const answers: string[] = [];
  for (const { text, isShown = false, accept, refusal } of questions) {
    for (;;) {
      const answer = await next(text, isShown);
      const accepted = answer.length > MAX_INPUT ? null : accept(answer.trim());
      if (accepted !== null) {
        answers.push(accepted);
        break;
      }
      explain(refusal);
    }
  }
  return answers;
}

function checked(text: string): string {
  const secret = text.trim();
  if (!secret || text.length > MAX_INPUT) throw new Problem("secretMissing");
  return secret;
}

async function readInput(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) {
    text += chunk;
    if (text.length > MAX_INPUT) break;
  }
  return text;
}

async function askTerminal(
  question: string,
  isShown: boolean,
): Promise<string> {
  const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() });
  const lines = createInterface({
    input: process.stdin,
    output: isShown ? process.stderr : nowhere,
    terminal: true,
    historySize: 0,
  });
  // Only now: from here on, the terminal does not show what is typed.
  if (isShown) {
    lines.setPrompt(question);
    lines.prompt();
  } else {
    process.stderr.write(question);
  }
  try {
    return await untilCancelled(
      (signal) =>
        new Promise((resolve, reject) => {
          const cancel = () => reject(new Problem("cancelled"));
          lines.once("line", resolve);
          lines.once("SIGINT", cancel);
          lines.once("close", cancel);
          signal.addEventListener("abort", cancel);
        }),
    );
  } finally {
    // Also gives the terminal its usual behaviour back.
    lines.close();
    if (!isShown) process.stderr.write("\n");
  }
}

/** Lets `run` clean up when the user or the system stops this program. */
export async function untilCancelled<T>(
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, cancel);
  try {
    return await run(controller.signal);
  } finally {
    for (const signal of signals) process.off(signal, cancel);
  }
}
