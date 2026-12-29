#!/usr/bin/env node
import { Console } from "node:console";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { commandLine, runCommand } from "./commands.ts";
import { messagesFor } from "./messages.ts";
import { createServer } from "./server.ts";

const args = process.argv.slice(2);
if (args.length > 0) {
  process.exitCode = await runCommand(args);
} else {
  // Standard output belongs to the protocol: a stray console.log would corrupt it.
  globalThis.console = new Console(process.stderr, process.stderr);
  const messages = messagesFor(process.env.MOODLE_AGENT_LANG, commandLine);
  serveStdio(() => createServer(messages, process.env), {
    onerror: (error) => console.error(`moodle-agent-mcp: ${error.message}`),
  });
  console.error(messages.ready);
}
