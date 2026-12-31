import type { Failure } from "./apart.ts";
import {
  isNotice,
  readAssignment,
  readCalendarMonth,
  readCalendarPage,
  readCourse,
  readFolder,
  readPage,
  readProfile,
  readResource,
} from "./course-page.ts";
import { type HtmlNode, htmlToText, parseHtml } from "./html.ts";
import { coursesFrom, instructionsFrom, sectionsFrom } from "./key-content.ts";
import { MoodleSite } from "./site.ts";

// Runs apart from the connector: see `extraction.ts`.

/** What a page can be read as, and how. */
const READERS = {
  // The pages that the user would see.
  profile: page(readProfile),
  course: page(readCourse),
  resource: page(readResource),
  page: page(readPage),
  folder: page(readFolder),
  assign: page(readAssignment),
  calendar: (html: string, site: MoodleSite) =>
    readCalendarPage(parseHtml(html), site, Date.now()) ?? {
      refused: "pageUnknown" as const,
    },
  calendarMonth: (html: string) =>
    readCalendarMonth(parseHtml(html)) ?? { refused: "pageUnknown" as const },
  // What Moodle gives to those who have a key.
  keyCourses: coursesFrom,
  keySections: sectionsFrom,
  keyInstructions: instructionsFrom,
  keyPage: (html: string) => htmlToText(parseHtml(html)),
};

type Readers = typeof READERS;
export type Kind = keyof Readers;
export type Input<K extends Kind> = Parameters<Readers[K]>[0];
export type Output<K extends Kind> = Exclude<ReturnType<Readers[K]>, Refused>;

export interface Request<K extends Kind> {
  kind: K;
  site: string;
  input: Input<K>;
}

interface Refused {
  refused: "notAllowed" | "pageUnknown";
}

export type PageAnswer<K extends Kind> =
  { read: Output<K> } | Refused | Failure;

export function readRequest(data: Buffer): PageAnswer<Kind> {
  const { kind, site, input } = JSON.parse(`${data}`) as Request<Kind>;
  const read = READERS[kind] as (
    input: Input<Kind>,
    site: MoodleSite,
  ) => Output<Kind> | Refused;
  const answer = read(input, new MoodleSite(site));
  return typeof answer === "object" && "refused" in answer
    ? answer
    : { read: answer };
}

function page<T extends object>(
  read: (nodes: HtmlNode[], site: MoodleSite) => T | null,
) {
  return (html: string, site: MoodleSite): T | Refused => {
    const nodes = parseHtml(html);
    return (
      read(nodes, site) ?? {
        refused: isNotice(nodes) ? "notAllowed" : "pageUnknown",
      }
    );
  };
}
