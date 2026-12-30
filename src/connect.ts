import { copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Context, sayIfInCache } from "./context.ts";
import { runProgram } from "./keychain.ts";
import { asTyped, findProgram, type Launch, launch } from "./launch.ts";
import {
  createPrivately,
  fileProblem,
  keepPrivate,
  readText,
} from "./private-file.ts";
import { Problem } from "./problem.ts";
import { agrees, Interview } from "./prompt.ts";
import { homeFolder } from "./settings.ts";
import { explain } from "./status.ts";

export const AGENT_NAMES = ["claude", "codex", "openbot"] as const;
export type AgentName = (typeof AGENT_NAMES)[number];

/** The name of our server among those of an agent. */
const ENTRY = "moodle";
/** They look for updates first, or ask a network that does not answer. */
const TIMEOUT_MS = 60_000;

/** An agent that has a command to connect a server. */
interface Agent {
  /** The file where this command writes. */
  file: string;
  /** What follows its name, to add our server. */
  add(launch: Launch): string[];
  remove: string[];
  /** What it starts for our entry. Null when there is none. */
  read(program: string | null): Promise<Launch | null>;
}

/** Shows how to connect an agent, and does it after a clear yes. */
export async function connect(context: Context): Promise<void> {
  const [name = "", ...others] = context.given;
  if (others.length > 0) throw new Problem("badUsage");
  if (name) {
    const agent = agentNamed(name);
    if (!agent) throw new Problem("unknownAgent");
    const ask = new Interview();
    try {
      return await connectAgent({ ...context, ask }, agent);
    } finally {
      ask.close();
    }
  }
  const { messages, say } = context;
  sayIfInCache(context);
  for (const name of AGENT_NAMES) {
    say(
      `${name === "openbot" ? forOpenBot(context) : commandFor(context, name)}\n`,
    );
  }
  say(messages.connectOne(AGENT_NAMES.join(", ")));
}

/** Null when there is none of this name. */
export function agentNamed(name: string): AgentName | null {
  return AGENT_NAMES.find((known) => known === name.toLowerCase()) ?? null;
}

export async function connectAgent(
  context: Context,
  name: AgentName,
): Promise<void> {
  const { messages, say } = context;
  if (name === "openbot") {
    sayIfInCache(context);
    return say(forOpenBot(context));
  }
  const agent = agents(process.env)[name];
  const ours = launchFor(context);
  const program = findProgram(name);
  const known = await agent.read(program);
  if (known && isSame(known, ours)) return say(messages.alreadyConnected(name));
  if (known) {
    const removal = asTyped([name, ...agent.remove]);
    throw new Problem("agentHasAnother", `${name} ${removal}`);
  }
  sayIfInCache(context);
  say(commandFor(context, name));
  // Its command is a script on some computers, or it is not installed.
  if (!program) return say(messages.runItYourself(name));
  const tell = (problem: Problem) => console.error(explain(messages, problem));
  const question = messages.askConnect(agent.file);
  if (!(await agrees(context.ask, question, false, tell))) {
    return say(messages.notConnected);
  }
  const copy = copyOf(agent.file);
  const result = await runProgram(program, agent.add(ours), "", TIMEOUT_MS);
  const added = await agent.read(program).catch(() => null);
  if (result?.code !== 0 || !added || !isSame(added, ours)) {
    if (copy && isUnchanged(agent.file, copy)) rmSync(copy);
    else if (copy) say(messages.copyKept(copy));
    throw new Problem("agentRefused", name);
  }
  say(messages.connectedTo(name));
  if (copy) say(messages.copyKept(copy));
}

/** What `signout` says of those that still start this program. */
export function removals(): string {
  const { claude, codex } = agents(process.env);
  return [
    asTyped(["claude", ...claude.remove]),
    asTyped(["codex", ...codex.remove]),
  ]
    .map((command) => `  ${command}`)
    .join("\n");
}

function launchFor({ messages }: Context): Launch {
  return launch(messages.locale.startsWith("fr"));
}

function commandFor(
  context: Context,
  name: Exclude<AgentName, "openbot">,
): string {
  const words = agents(process.env)[name].add(launchFor(context));
  return context.messages.connectWith(name, asTyped([name, ...words]));
}

function forOpenBot(context: Context): string {
  const { command, args, env } = launchFor(context);
  const variables = Object.entries(env).map(
    ([key, value]) => `${key}=${value}`,
  );
  return context.messages.connectOpenBot(ENTRY, command, args, variables);
}

function agents(
  env: NodeJS.ProcessEnv,
): Record<Exclude<AgentName, "openbot">, Agent> {
  const home = homeFolder(env);
  const variables = (launch: Launch) =>
    Object.entries(launch.env).flatMap(([key, value]) => [
      "--env",
      `${key}=${value}`,
    ]);
  const claude = join(env.CLAUDE_CONFIG_DIR || home, ".claude.json");
  return {
    claude: {
      file: claude,
      // The name comes first: `--env` takes everything up to the next option.
      add: (launch) =>
        ["mcp", "add", "--scope", "user", ENTRY]
          .concat(variables(launch))
          .concat("--", launch.command, launch.args),
      remove: ["mcp", "remove", "--scope", "user", ENTRY],
      async read() {
        const text = readText(claude);
        if (text === null) return null;
        try {
          const entry = JSON.parse(text).mcpServers?.[ENTRY];
          return entry ? launchIn(entry) : null;
        } catch {
          throw new Problem("agentUnreadable", claude);
        }
      },
    },
    codex: {
      file: join(env.CODEX_HOME || join(home, ".codex"), "config.toml"),
      add: (launch) =>
        ["mcp", "add", ENTRY]
          .concat(variables(launch))
          .concat("--", launch.command, launch.args),
      remove: ["mcp", "remove", ENTRY],
      // Asked, since adding an entry would replace another one in silence.
      async read(program) {
        if (!program) return null;
        const ask = ["mcp", "list", "--json"];
        const found = await runProgram(program, ask, "", TIMEOUT_MS);
        try {
          if (found?.code !== 0) throw found;
          const list = JSON.parse(found.stdout) as { name?: string }[];
          const entry = list.find(({ name }) => name === ENTRY);
          return entry ? launchIn(entry) : null;
        } catch {
          throw new Problem("agentRefused", "codex");
        }
      },
    },
  };
}

/** Claude and Codex give the same fields, one level deeper for the second. */
function launchIn(entry: object): Launch {
  const { command, args, env } = (
    "transport" in entry ? entry.transport : entry
  ) as Partial<Launch>;
  return { command: command ?? "", args: args ?? [], env: env ?? {} };
}

function isSame(a: Launch, b: Launch): boolean {
  const flat = ({ command, args, env }: Launch) =>
    JSON.stringify([command, args, Object.entries(env).sort()]);
  return flat(a) === flat(b);
}

/** Next to the file, for this user only: it can hold secrets of the agent. */
function copyOf(file: string): string | null {
  if (!existsSync(file)) return null;
  const day = new Date().toISOString().replace(/\..*|[-:]/g, "");
  const copy = `${file}.before-moodle-agent-mcp-${day}`;
  try {
    createPrivately(copy, () => copyFileSync(file, copy));
    keepPrivate(copy);
    return copy;
  } catch (error) {
    throw fileProblem(error, copy);
  }
}

function isUnchanged(file: string, copy: string): boolean {
  return existsSync(file) && readFileSync(file).equals(readFileSync(copy));
}
