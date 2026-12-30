#!/usr/bin/env node
/**
 * Stands for the programs `claude` and `codex`: only their commands about
 * servers, with the file that each one writes. See `connect.test.ts`.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

interface Entry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

const name = basename(process.argv[1] ?? "");
const folder = process.env.FAKE_AGENTS ?? "";
const home = process.env.HOME ?? "";
const [mcp, action, ...given] = process.argv.slice(2);
/** It does what is asked, then says that it failed. */
if (existsSync(join(folder, "failing"))) process.exitCode = 1;
const words = JSON.stringify(process.argv.slice(2));
appendFileSync(join(folder, "calls"), `${name} ${words}\n`);

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

if (mcp !== "mcp") stop("unknown command");
if (existsSync(join(folder, "refusing"))) stop("error: SECRET-OF-THE-AGENT");

/** What follows the name of our server, as both of them read it. */
function entryIn(args: string[]): { server: string; entry: Entry } {
  const end = args.indexOf("--");
  const [server = "", ...options] = args.slice(0, end);
  const [command = "", ...others] = args.slice(end + 1);
  const env: Record<string, string> = {};
  for (let index = 0; index < options.length; index += 2) {
    const [, key = "", value = ""] =
      /^([^=]+)=(.*)$/s.exec(options[index + 1] ?? "") ?? [];
    if (options[index] !== "--env" || !key) stop("invalid environment");
    env[key] = value;
  }
  return { server, entry: { command, args: others, env } };
}

if (name === "claude") {
  const file = join(process.env.CLAUDE_CONFIG_DIR || home, ".claude.json");
  const all = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  if (action !== "add" || given.splice(0, 2).join(" ") !== "--scope user") {
    stop("unknown command");
  }
  const { server, entry } = entryIn(given);
  if (all.mcpServers?.[server]) stop(`${server} already exists`);
  all.mcpServers = {
    ...all.mcpServers,
    [server]: { type: "stdio", ...entry },
  };
  if (!existsSync(join(folder, "idle"))) {
    writeFileSync(file, JSON.stringify(all, null, 2));
  }
} else {
  const file = join(
    process.env.CODEX_HOME || join(home, ".codex"),
    "config.toml",
  );
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (action === "list" && given.join() === "--json") {
    // Its own format is not read here: each entry is a comment too.
    const entries = [...text.matchAll(/^#entry (.*)$/gm)].map(([, entry]) =>
      JSON.parse(entry ?? ""),
    );
    console.info(JSON.stringify(entries));
  } else if (action === "add") {
    const { server, entry } = entryIn(given);
    const env = Object.keys(entry.env).length > 0 ? entry.env : null;
    const transport = { type: "stdio", ...entry, env, cwd: null };
    const line = JSON.stringify({ name: server, enabled: true, transport });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${text}[mcp_servers.${server}]\n#entry ${line}\n`);
  } else {
    stop("unknown command");
  }
}
