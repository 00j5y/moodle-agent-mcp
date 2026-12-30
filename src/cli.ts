#!/usr/bin/env node
import { Console } from "node:console";
import { commandLine, runCommand } from "./commands.ts";
import { messagesFor } from "./messages.ts";

// Node.js 22 tells at each start that its SQLite is new: users can do nothing
// about it, and it would hide what we say.
const [show] = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (warning) => {
  if (warning.name !== "ExperimentalWarning") show?.(warning);
});

const args = process.argv.slice(2);
if (args.length > 0) {
  process.exitCode = await runCommand(args);
} else {
  // Standard output belongs to the protocol: a stray console.log would corrupt it.
  globalThis.console = new Console(process.stderr, process.stderr);
  // Commands do without the protocol, long to load.
  const { serveStdio } = await import("@modelcontextprotocol/server/stdio");
  const { createServer } = await import("./server.ts");
  const messages = messagesFor(process.env.MOODLE_AGENT_LANG, commandLine);
  serveStdio(() => createServer(messages, process.env), {
    onerror: (error) => console.error(`moodle-agent-mcp: ${error.message}`),
  });
  console.error(messages.ready);
}
