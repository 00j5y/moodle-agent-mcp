#!/usr/bin/env node
import { Console } from "node:console";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { messagesFor } from "./messages.ts";
import { createServer } from "./server.ts";

// Standard output belongs to the protocol: a stray console.log would corrupt it.
globalThis.console = new Console(process.stderr, process.stderr);

const messages = messagesFor(process.env.MOODLE_AGENT_LANG);

serveStdio(() => createServer(messages, process.env), {
  onerror: (error) => console.error(`moodle-agent-mcp: ${error.message}`),
});
console.error(messages.ready);
