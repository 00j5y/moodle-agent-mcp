import { Console } from "node:console";
import { runCommand } from "./commands.ts";
import { commandLine } from "./context.ts";
import { messagesFor } from "./messages.ts";

// Node.js 22 tells at each start that its SQLite is new: users can do nothing
// about it, and it would hide what we say.
const [show] = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (warning) => {
  if (warning.name !== "ExperimentalWarning") show?.(warning);
});

// Opened now: on macOS this takes one more file, and there may be none left later,
// when there is a reminder to show or a failure to tell.
void [process.stdout, process.stderr];

const args = process.argv.slice(2);
if (args.length > 0) {
  const code = await runCommand(args);
  // The command may have noted by itself that a part of it failed.
  process.exitCode ||= code;
} else {
  // Standard output belongs to the protocol: a stray console.log would corrupt it.
  globalThis.console = new Console(process.stderr, process.stderr);
  // Commands do without the protocol, long to load.
  const { serveStdio } = await import("@modelcontextprotocol/server/stdio");
  const { Outbox } = await import("./outbox.ts");
  const { createServer } = await import("./server.ts");
  const messages = messagesFor(process.env.MOODLE_AGENT_LANG, commandLine);
  const outbox = new Outbox();
  const server = () =>
    createServer(messages, process.env, (request, run) =>
      outbox.afterAnswer(request, run),
    );
  serveStdio(server, {
    transport: outbox,
    onerror: (error) => console.error(`moodle-agent-mcp: ${error.message}`),
  });
  console.error(messages.ready);
}
