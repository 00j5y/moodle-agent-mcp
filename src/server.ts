import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { Connections } from "./connections.ts";
import { CourseAnswers } from "./course-answers.ts";
import { Courses } from "./courses.ts";
import type { Messages } from "./messages.ts";
import { Pace } from "./pace.ts";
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
const MAX_ID = 1_000_000_000_000;
const annotations = { readOnlyHint: true, openWorldHint: true };

export function createServer(
  messages: Messages,
  env: NodeJS.ProcessEnv,
): McpServer {
  const server = new McpServer({ name, version });

  let connections: Connections | undefined;
  let courses: Courses | undefined;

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

  /** From an up-to-date calendar. */
  function answerDates(write: (calendar: Calendar) => string) {
    return answer(async () => {
      const { connections, settings } = open();
      return [await withCalendar(connections, settings, messages, write)];
    });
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
      answerDates(({ store, state, id, present }) =>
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
      answerDates(({ store, state, id, now, present }) =>
        present.changes(state, store.changes(id, now - days * DAY_MS)),
      ),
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

  return server;
}
