import type { FakeCourse, FakeEvent } from "./data.ts";

/** Writes the calendar the way Moodle 4.5 exports it, oddities included. */
export function toICal(
  events: FakeEvent[],
  courses: FakeCourse[],
  host: string,
  now: Date,
): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "METHOD:PUBLISH",
    "PRODID:-//Moodle Pty Ltd//NONSGML Moodle Version 2024100700//EN",
    "VERSION:2.0",
  ];
  for (const event of events) {
    const end = event.start.getTime() + (event.minutes ?? 0) * 60_000;
    const course = courses.find(({ id }) => id === event.courseId);
    lines.push(
      "BEGIN:VEVENT",
      `UID:${event.id}@${host}`,
      `SUMMARY:${escapeText(forWebPage(event.summary))}`,
      `DESCRIPTION:${escapeText(event.description)}`,
      "CLASS:PUBLIC",
      `LAST-MODIFIED:${utc(event.modified)}`,
      `DTSTAMP:${utc(now)}`,
      `DTSTART:${utc(event.start)}`,
      `DTEND:${utc(new Date(end))}`,
    );
    if (course) {
      lines.push(`CATEGORIES:${escapeText(forWebPage(course.shortName))}`);
    }
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map((line) => `${fold(line)}\r\n`).join("");
}

function utc(date: Date): string {
  return date.toISOString().replace(/[-:]|\.\d+/g, "");
}

/** Moodle does so for titles and names of courses, not for descriptions. */
function forWebPage(text: string): string {
  return text
    .replace(/&(?!\w{1,8};|#\w{1,7};)/g, "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeText(text: string): string {
  return text.replace(/[\\,;]/g, "\\$&").replace(/\n/g, "\\n");
}

/**
 * Moodle folds by characters, not bytes, and leaves a line holding a single
 * tab after each folded value. Readers have to cope with both.
 */
function fold(line: string): string {
  const characters = [...line];
  if (characters.length <= 75) return line;
  let folded = "";
  for (let i = 0; i < characters.length; i += 75) {
    folded += `${characters.slice(i, i + 75).join("")}\r\n\t`;
  }
  return folded;
}
