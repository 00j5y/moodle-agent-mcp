import { execFile } from "node:child_process";
import { cli, type Home } from "./agent.ts";

/** Skips a test where a terminal cannot be made. */
export const needsTerminal = {
  skip: process.platform !== "linux" && "needs the `script` command of Linux",
};

/**
 * Types in a real terminal, that `script` makes: each text once its question
 * is there. Returns what its screen shows.
 */
export async function inTerminal(
  home: Home,
  args: string[],
  ...answers: [question: string, typed: string][]
): Promise<string> {
  const command = [process.execPath, cli, ...args]
    .map((arg) => `'${arg}'`)
    .join(" ");
  const child = execFile("script", ["-qec", command, "/dev/null"], {
    env: { ...home.env, PATH: process.env.PATH },
    timeout: 60_000,
  });
  let screen = "";
  let read = 0;
  child.stdout?.on("data", (text) => {
    screen += text;
    const [question, typed] = answers[0] ?? [];
    if (!question || !screen.includes(question, read)) return;
    read = screen.length;
    answers.shift();
    child.stdin?.write(typed ?? "");
  });
  await new Promise((done) => child.on("close", done));
  return screen;
}
