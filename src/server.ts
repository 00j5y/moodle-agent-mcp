import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { Connections } from "./connections.ts";
import type { Messages } from "./messages.ts";
import { readSettings } from "./settings.ts";
import {
  type Calendar,
  connectionStatus,
  explain,
  withCalendar,
} from "./status.ts";

const { name, version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { name: string; version: string };

const DAY_MS = 86_400_000;
const annotations = { readOnlyHint: true, openWorldHint: true };

export function createServer(
  messages: Messages,
  env: NodeJS.ProcessEnv,
): McpServer {
  const server = new McpServer({ name, version });

  let connections: Connections | undefined;

  /** The environment does not change, so the keychain is asked only once. */
  function open() {
    const settings = readSettings(env);
    connections ??= new Connections(settings);
    return { connections, settings };
  }

  /** Answers from an up-to-date calendar, or explains why it cannot. */
  async function answer(write: (calendar: Calendar) => string) {
    try {
      const { connections, settings } = open();
      const text = await withCalendar(connections, settings, messages, write);
      return { content: [{ type: "text" as const, text }] };
    } catch (error) {
      const text = explain(messages, error);
      return { content: [{ type: "text" as const, text }], isError: true };
    }
  }

  async function status(): Promise<string> {
    try {
      const { connections, settings } = open();
      return await connectionStatus(connections, settings, messages);
    } catch (error) {
      return explain(messages, error);
    }
  }

  server.registerTool(
    "connection_status",
    {
      title: messages.statusTitle,
      description: messages.statusDescription,
      annotations,
    },
    // Saying that something is wrong is what this tool is for: no error.
    async () => ({ content: [{ type: "text", text: await status() }] }),
  );

  server.registerTool(
    "upcoming_deadlines",
    {
      title: messages.deadlinesTitle,
      description: messages.deadlinesDescription,
      inputSchema: z.object({
        days: z
          .number()
          .int()
          .min(1)
          .max(366)
          .default(14)
          .describe(messages.deadlinesDays),
      }),
      annotations,
    },
    ({ days }) =>
      answer(({ store, state, id, present }) =>
        present.deadlines(state, store.events(id), days),
      ),
  );

  server.registerTool(
    "recent_changes",
    {
      title: messages.changesTitle,
      description: messages.changesDescription,
      inputSchema: z.object({
        days: z
          .number()
          .int()
          .min(1)
          .max(366)
          .default(7)
          .describe(messages.changesDays),
      }),
      annotations,
    },
    ({ days }) =>
      answer(({ store, state, id, now, present }) =>
        present.changes(state, store.changes(id, now - days * DAY_MS)),
      ),
  );

  return server;
}
