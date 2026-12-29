import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import type { Messages } from "./messages.ts";

const { name, version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { name: string; version: string };

export function createServer(messages: Messages): McpServer {
  const server = new McpServer({ name, version });

  server.registerTool(
    "connection_status",
    {
      title: messages.statusTitle,
      description: messages.statusDescription,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => ({ content: [{ type: "text", text: messages.notConfigured }] }),
  );

  return server;
}
