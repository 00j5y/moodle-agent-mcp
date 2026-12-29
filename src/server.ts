import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import type { Messages } from "./messages.ts";
import { Presentation } from "./presentation.ts";
import { Problem } from "./problem.ts";
import { updateCalendar } from "./reading.ts";
import { readSettings } from "./settings.ts";
import { type CalendarState, Store } from "./store.ts";

const { name, version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { name: string; version: string };

const DAY_MS = 86_400_000;
const annotations = { readOnlyHint: true, openWorldHint: true };

interface Context {
  store: Store;
  state: CalendarState;
  calendar: string;
  dataFile: string;
  now: number;
  present: Presentation;
}

export function createServer(
  messages: Messages,
  env: NodeJS.ProcessEnv,
): McpServer {
  const server = new McpServer({ name, version });

  /** Answers from an up-to-date calendar, or explains why it cannot. */
  async function answer(write: (context: Context) => string) {
    try {
      const { link, zone, dataFile } = readSettings(env);
      const text = await Store.use(dataFile, async (store) => {
        const state = await updateCalendar(store, link, zone);
        if (state.readAt === null) {
          throw state.problem ?? new Problem("unexpected");
        }
        const now = Date.now();
        const present = new Presentation(messages, zone, now);
        return write({
          store,
          state,
          calendar: link.id,
          dataFile,
          now,
          present,
        });
      });
      return { content: [{ type: "text" as const, text }] };
    } catch (error) {
      const { code, detail } =
        error instanceof Problem ? error : new Problem("unexpected");
      const text = messages.problems[code](detail);
      return { content: [{ type: "text" as const, text }], isError: true };
    }
  }

  server.registerTool(
    "connection_status",
    {
      title: messages.statusTitle,
      description: messages.statusDescription,
      annotations,
    },
    async () => {
      const status = await answer(
        ({ store, state, calendar, dataFile, present }) =>
          present.status(state, store.events(calendar), dataFile),
      );
      // Saying that something is wrong is what this tool is for.
      return { content: status.content };
    },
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
      answer(({ store, state, calendar, present }) =>
        present.deadlines(state, store.events(calendar), days),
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
      answer(({ store, state, calendar, now, present }) =>
        present.changes(state, store.changes(calendar, now - days * DAY_MS)),
      ),
  );

  return server;
}
