import { createInterface } from "node:readline";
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

/** From the keyboard without showing it, or from standard input. */
export async function askSecret(question: string): Promise<string> {
  const text = process.stdin.isTTY
    ? await askTerminal(question, false)
    : await readInput();
  const secret = text.trim();
  if (!secret || text.length > MAX_INPUT) throw new Problem("secretMissing");
  return secret;
}

/**
 * Asks again for what is refused, once `explain` has told why. From standard
 * input, each line answers a question, and a refusal ends it all.
 */
export async function askEach(
  questions: Question[],
  explain: (refusal: Problem) => void,
): Promise<string[]> {
  const given = process.stdin.isTTY ? null : await readInput();
  const lines = given?.trimEnd().split(/\r?\n/);
  if (given !== null && (!given.trim() || given.length > MAX_INPUT)) {
    throw new Problem("secretMissing");
  }
  if (lines && lines.length > questions.length) {
    throw new Problem("secretMissing");
  }
  const answers: string[] = [];
  for (const [index, question] of questions.entries()) {
    const { text, isShown = false, accept, refusal } = question;
    for (;;) {
      const answer = lines
        ? (lines[index] ?? "")
        : await askTerminal(text, isShown);
      const accepted = accept(answer.trim());
      if (accepted !== null) {
        answers.push(accepted);
        break;
      }
      if (lines) throw refusal;
      explain(refusal);
    }
  }
  return answers;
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
