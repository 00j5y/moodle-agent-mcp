import { readFileSync } from "node:fs";
import {
  CLIENT_INFO_META_KEY,
  McpServer,
  type RequestId,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod";
import type { CalendarLink } from "./calendar-link.ts";
import { Connections } from "./connections.ts";
import { CourseAnswers } from "./course-answers.ts";
import { Courses } from "./courses.ts";
import type { Deliveries } from "./deliveries.ts";
import { MAX_NOTICES, pending } from "./engine.ts";
import type { Messages } from "./messages.ts";
import { Pace } from "./pace.ts";
import { Presentation } from "./presentation.ts";
import { insist, isBusy } from "./private-file.ts";
import { Problem } from "./problem.ts";
import { AGENTS, readReminderSettings } from "./reminder-settings.ts";
import { readSettings } from "./settings.ts";
import {
  type Calendar,
  connectionStatus,
  explain,
  withCalendar,
} from "./status.ts";
import { type CalendarState, Store } from "./store.ts";

const { name, version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { name: string; version: string };

const DAY_MS = 86_400_000;
const MAX_ID = 1_000_000_000_000;
const annotations = { readOnlyHint: true, openWorldHint: true };
/** These tools note something on this computer. Still nothing on Moodle. */
const notes = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: true,
};

export function createServer(
  messages: Messages,
  env: NodeJS.ProcessEnv,
  /** Runs something once the answer to a request has been given. */
  afterAnswer: (request: RequestId, run: () => void) => void,
): McpServer {
  const { instructions } = messages;
  const server = new McpServer({ name, version }, { instructions });

  let connections: Connections | undefined;
  let courses: Courses | undefined;

  /** Reminders given to the agent, and not recorded yet. */
  const given: ((deliveries: Deliveries) => void)[] = [];

  /** The environment does not change, so the keychain is asked only once. */
  function open() {
    const settings = readSettings(env);
    connections ??= new Connections(settings);
    courses ??= new Courses(connections, new Pace(settings.paceFile));
    return { connections, courses, settings };
  }

  /** Gives what `read` found, or explains why there is nothing. */
  async function answer(read: () => Promise<string[]>) {
    try {
      const texts = await read();
      return {
        content: texts.map((text) => ({ type: "text" as const, text })),
      };
    } catch (error) {
      const text = explain(messages, error);
      return { content: [{ type: "text" as const, text }], isError: true };
    }
  }

  /**
   * Answers from an up-to-date calendar, whenever possible. When another
   * program holds the file for too long, from what `find` last found.
   */
  function datesFrom<Found>(find: (calendar: Calendar) => Found) {
    let last:
      | { link: CalendarLink; state: CalendarState; found: Found }
      | undefined;

    async function read() {
      const { connections, settings } = open();
      try {
        last = await withCalendar(
          connections,
          settings,
          messages,
          (calendar) => {
            const { link, state } = calendar;
            return { link, state, found: find(calendar) };
          },
        );
        return last;
      } catch (error) {
        if (!isBusy(error) || !last) throw error;
        // The user may have signed out, or changed the link, since then.
        const { id } = await connections.calendarLink();
        if (id !== last.link.id) throw error;
        const problem = new Problem("storeBusy");
        return { ...last, state: { ...last.state, problem } };
      }
    }

    return (
      write: (present: Presentation, state: CalendarState, it: Found) => string,
    ) =>
      answer(async () => {
        const { link, state, found } = await read();
        const { zone } = open().settings;
        const present = new Presentation(messages, zone, Date.now(), link);
        return [write(present, state, found)];
      });
  }

  const answerDeadlines = datesFrom(({ store, id }) => ({
    events: store.events(id),
    done: store.deliveries.done(id),
  }));
  const answerChanges = datesFrom(({ store, id }) => store.changes(id, 0));

  function recordGiven({ deliveries }: Store): void {
    for (; given[0]; given.shift()) given[0](deliveries);
  }

  function answerCourses<T>(
    read: (courses: Courses) => Promise<T>,
    write: (answers: CourseAnswers, found: T) => string[],
  ) {
    return answer(async () => {
      const { connections, courses, settings } = open();
      const found = await read(courses);
      const hide = await connections.secretHider();
      const { zone } = settings;
      const answers = new CourseAnswers(messages, zone, Date.now(), hide);
      return write(answers, found).map(hide);
    });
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
      answerDeadlines((present, state, { events, done }) =>
        present.deadlines(state, events, days, done),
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
      answerChanges((present, state, changes) => {
        const since = Date.now() - days * DAY_MS;
        const recent = changes.filter(({ detectedAt }) => detectedAt >= since);
        return present.changes(state, recent);
      }),
  );

  const id = z.number().int().min(1).max(MAX_ID);
  const part = z.number().int().min(1).max(MAX_ID).default(1);

  server.registerTool(
    "my_courses",
    {
      title: messages.coursesTitle,
      description: messages.coursesDescription,
      inputSchema: z.object({ part: part.describe(messages.partNumber) }),
      annotations,
    },
    ({ part }) =>
      answerCourses(
        (courses) => courses.list(),
        (answers, found) => [answers.courses(found, part)],
      ),
  );

  server.registerTool(
    "course_content",
    {
      title: messages.contentTitle,
      description: messages.contentDescription,
      inputSchema: z.object({
        course: id.describe(messages.courseId),
        section: z
          .number()
          .int()
          .min(0)
          .max(MAX_ID)
          .optional()
          .describe(messages.sectionNumber),
        part: part.describe(messages.partNumber),
      }),
      annotations,
    },
    ({ course, section, part }) =>
      answerCourses(
        (courses) => courses.content(course, section),
        (answers, found) => [
          section === undefined
            ? answers.course(found, course, part)
            : answers.section(found, course, section, part),
        ],
      ),
  );

  server.registerTool(
    "read_course_item",
    {
      title: messages.readTitle,
      description: messages.readDescription,
      inputSchema: z.object({
        course: id.describe(messages.courseId),
        item: id.describe(messages.itemId),
        file: z.string().max(1000).optional().describe(messages.fileName),
        part: part.describe(messages.partNumber),
      }),
      annotations,
    },
    ({ course, item, file, part }) =>
      answerCourses(
        (courses) => courses.read(course, item, file),
        (answers, found) => answers.reading(found, course, part),
      ),
  );

  server.registerTool(
    "pending_reminders",
    {
      title: messages.pendingTitle,
      description: messages.pendingDescription,
      annotations: notes,
    },
    (context) =>
      answer(async () => {
        const { connections, settings } = open();
        const reminders = readReminderSettings(settings.settingsFile);
        if (!reminders.destinations.includes(AGENTS)) {
          return [messages.agentsOff];
        }
        const agent = agentName(server, context);
        return withCalendar(connections, settings, messages, (calendar) => {
          const { store, id, state, present } = calendar;
          // They could not be recorded: better later than twice.
          if (state.problem?.code === "storeBusy") throw state.problem;
          recordGiven(store);
          const all = pending(calendar, reminders, agent);
          const notices = all.slice(0, MAX_NOTICES);
          // Lost on the way, they will be given again.
          afterAnswer(context.mcpReq.id, () => {
            if (notices.length === 0) return;
            const booking = { notices, claimedAt: null };
            const now = Date.now();
            given.push((to) => to.sent(agent, id, booking, now));
            // Without waiting for the file: other requests would wait too.
            insist(() => Store.use(settings.dataFile, recordGiven, 0)).catch(
              (error) => console.error(explain(messages, error)),
            );
          });
          return [present.pending(state, notices, all.length - notices.length)];
        });
      }),
  );

  server.registerTool(
    "mark_as_done",
    {
      title: messages.doneTitle,
      description: messages.doneDescription,
      inputSchema: z.object({
        deadline: z.string().max(100).describe(messages.deadlineId),
        done: z.boolean().default(true).describe(messages.doneFlag),
      }),
      annotations: notes,
    },
    ({ deadline, done }) =>
      answer(async () => {
        const { connections, settings } = open();
        return withCalendar(connections, settings, messages, (calendar) => {
          const { store, state, id, present } = calendar;
          const event = store.events(id).find((known) => known.id === deadline);
          if (!event) throw new Problem("unknownDeadline");
          store.deliveries.setDone(id, event.uid, done);
          return [present.marked(state, event, done)];
        });
      }),
  );

  return server;
}

/** Newer agents introduce themselves in each request. */
const introduction = z.object({
  [CLIENT_INFO_META_KEY]: z.object({ name: z.string() }),
});

/** Each agent shows its own reminders: one does not use up those of others. */
function agentName(server: McpServer, { mcpReq }: ServerContext): string {
  const introduced = introduction.safeParse(mcpReq.envelope);
  const client = introduced.success
    ? introduced.data[CLIENT_INFO_META_KEY]
    : server.server.getClientVersion();
  const name = (client?.name ?? "").toLowerCase();
  // The same agent goes by several names: claude-code, claude-ai...
  const family = ["claude", "codex"].find((known) => name.includes(known));
  return `${AGENTS}:${family ?? name.replace(/[^a-z0-9]+/g, "-").slice(0, 50)}`;
}
