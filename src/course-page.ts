import type { Course, Files, Item, Opened, Section } from "./course-model.ts";
import {
  closest,
  find,
  findAll,
  type HtmlElement,
  type HtmlNode,
  hasClass,
  htmlToLine,
  htmlToText,
} from "./html.ts";
import { filesAt, numberIn } from "./moodle-file.ts";
import type { MoodleSite } from "./site.ts";

// Moodle's pages change from one site to another. This only relies on what
// moves little: the shape of addresses, and the data Moodle's own scripts use.
// Null everywhere means "this page was not understood", never "empty".

type Nodes = HtmlNode[];

/** The user's own profile, with all their courses. */
export function readProfile(nodes: Nodes, site: MoodleSite): Course[] | null {
  const courses = new Map<number, Course>();
  for (const link of findAll(nodes, ({ name }) => name === "a")) {
    const url = pageAt(site, link.attribs.href);
    // The same page without `showallcourses` is the profile of somebody.
    if (
      !url?.searchParams.has("showallcourses") ||
      site.pathOf(url) !== "/user/view.php"
    ) {
      continue;
    }
    const id = numberIn(url, "course");
    const name = htmlToLine(link.children);
    if (id === null || !name || courses.has(id)) continue;
    const isHidden = hasClass(link, "dimmed");
    courses.set(id, {
      id,
      name,
      shortName: "",
      isHidden,
      start: null,
      end: null,
    });
  }
  const isProfile = find(
    nodes,
    (element) =>
      hasClass(element, "userprofile") || hasClass(element, "profile_tree"),
  );
  return courses.size > 0 || isProfile ? [...courses.values()] : null;
}

export function readCourse(nodes: Nodes, site: MoodleSite): Section[] | null {
  const elements = findAll(nodes, isSection);
  const isCourse = find(
    nodes,
    ({ attribs }) => attribs["data-for"] === "course_sectionlist",
  );
  if (elements.length === 0 && !isCourse) return null;
  const sections = new Map<HtmlElement, Section>();
  for (const element of elements) {
    const number = Number(
      element.attribs["data-number"] ?? element.attribs.id?.slice(8),
    );
    if (!Number.isInteger(number)) continue;
    // Not in the sections inside this one.
    const own = (test: (element: HtmlElement) => boolean) =>
      find(
        element.children,
        (inner) =>
          test(inner) &&
          closest(inner, isSection) === element &&
          !closest(inner, isItem),
      );
    const around = closest(element, isSection);
    const title = own((inner) => hasClass(inner, "sectionname"));
    const summary = own((inner) => hasClass(inner, "summarytext"));
    sections.set(element, {
      number,
      name:
        element.attribs["data-sectionname"]?.trim() || textOf(title, "line"),
      summary: textOf(summary),
      isHidden: hasClass(element, "hidden"),
      restriction: textOf(own(isRestriction), "line"),
      parent: (around && sections.get(around)?.number) ?? null,
      items: [],
      isLoaded: !hasClass(element, "section-summary"),
    });
  }
  for (const element of findAll(nodes, isItem)) {
    const around = closest(element, isSection);
    const item = readItem(element, site);
    if (item && around) sections.get(around)?.items.push(item);
  }
  return [...sections.values()];
}

function isSection({ name, attribs }: HtmlElement): boolean {
  return (
    name === "li" &&
    (attribs["data-for"] === "section" ||
      /^section-\d+$/.test(attribs.id ?? ""))
  );
}

function isItem({ name, attribs }: HtmlElement): boolean {
  return name === "li" && /^module-\d+$/.test(attribs.id ?? "");
}

function isRestriction({ attribs }: HtmlElement): boolean {
  return attribs["data-region"] === "availabilityinfo";
}

function readItem(element: HtmlElement, site: MoodleSite): Item | null {
  const id = Number(element.attribs.id?.slice(7));
  const type = /(?:^|\s)modtype_([a-z][a-z0-9_]*)/.exec(
    element.attribs.class ?? "",
  )?.[1];
  // A subsection is a section: its own items are read with it.
  if (!type || type === "subsection") return null;
  const inside = (test: (element: HtmlElement) => boolean) =>
    find(element.children, test);
  const link = inside(
    ({ name, attribs }) =>
      name === "a" && isPageOf(site, attribs.href, type, id),
  );
  const named = inside(({ attribs }) => !!attribs["data-activityname"]);
  const found = filesIn(type === "folder" ? element.children : [], site, type);
  return {
    id,
    type,
    name:
      textOf(
        inside((inner) => hasClass(inner, "instancename")),
        "line",
      ) ||
      (named?.attribs["data-activityname"] ?? ""),
    isHidden: inside((inner) => hasClass(inner, "hiddenactivity")) !== null,
    // Moodle gives no link to what this account cannot open.
    isOpen: link !== null || type === "label" || hasAny(found),
    restriction: textOf(inside(isRestriction), "line"),
    text: textOf(inside((inner) => hasClass(inner, "activity-altcontent"))),
    dates: readDates(element.children),
    ...found,
    files: hasAny(found) ? found.files : null,
  };
}

/** The file that the page of a document shows or links to. */
export function readResource(nodes: Nodes, site: MoodleSite): Opened | null {
  const found = filesIn(contentOf(nodes), site, "resource");
  return hasAny(found) ? { text: "", dates: [], ...found } : null;
}

export function readPage(nodes: Nodes, site: MoodleSite): Opened | null {
  const box = find(
    contentOf(nodes),
    (element) => hasClass(element, "generalbox") && !isIntro(element),
  );
  if (!box) return null;
  return {
    text: textOf(box),
    dates: [],
    ...filesIn(box.children, site, "page"),
  };
}

export function readFolder(nodes: Nodes, site: MoodleSite): Opened | null {
  const content = contentOf(nodes);
  const found = filesIn(content, site, "folder");
  const isFolder = find(
    content,
    ({ attribs }) =>
      /^folder_tree/.test(attribs.id ?? "") ||
      /foldertree/.test(attribs.class ?? ""),
  );
  return hasAny(found) || isFolder ? { text: "", dates: [], ...found } : null;
}

/** Only what the teacher wrote: the rest of the page is about the student. */
export function readAssignment(nodes: Nodes, site: MoodleSite): Opened | null {
  // Both come before the main content, which is about the student's work.
  const intro = find(nodes, isIntro);
  const dates = readDates(nodes);
  // An assignment that is not open yet can hide its instructions.
  const isAssignment = find(
    nodes,
    ({ name, attribs }) =>
      name === "body" && attribs.id === "page-mod-assign-view",
  );
  if (!intro && !isAssignment) return null;
  return {
    text: textOf(intro),
    dates,
    ...filesIn(intro?.children ?? [], site, "assign"),
  };
}

/** Moodle's way to say no, on a page like any other. */
export function isNotice(nodes: Nodes): boolean {
  return find(nodes, ({ attribs }) => attribs.id === "notice") !== null;
}

function contentOf(nodes: Nodes): Nodes {
  const main = find(nodes, ({ attribs }) => attribs.role === "main");
  return main ? main.children : nodes;
}

function isIntro(element: HtmlElement): boolean {
  return (
    element.attribs.id === "intro" || hasClass(element, "activity-description")
  );
}

function readDates(nodes: Nodes): string[] {
  const region = find(
    nodes,
    ({ attribs }) => attribs["data-region"] === "activity-dates",
  );
  return textOf(region)
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function filesIn(nodes: Nodes, site: MoodleSite, type: string): Files {
  const addresses: string[] = [];
  for (const element of findAll(nodes, () => true)) {
    // The description of a document can link to another one.
    if (type === "resource" && (isIntro(element) || closest(element, isIntro)))
      continue;
    const { href, src, data } = element.attribs;
    addresses.push(...[href, src, data].flatMap((address) => address || []));
  }
  return filesAt(site, type, addresses);
}

function hasAny({ files, hasRefusedFile }: Files): boolean {
  return files.length > 0 || hasRefusedFile;
}

function textOf(element: HtmlElement | null, shape?: "line"): string {
  if (!element) return "";
  return shape ? htmlToLine(element.children) : htmlToText(element.children);
}

function pageAt(site: MoodleSite, address: string | undefined): URL | null {
  const url = address ? URL.parse(address, `${site.url}/`) : null;
  return url && site.contains(url) ? url : null;
}

function isPageOf(
  site: MoodleSite,
  address: string | undefined,
  type: string,
  id: number,
): boolean {
  const url = pageAt(site, address);
  return (
    url !== null &&
    site.pathOf(url) === `/mod/${type}/view.php` &&
    numberIn(url, "id") === id
  );
}

/** One date, as a calendar page of Moodle shows it. Times are in seconds. */
export interface PageEvent {
  id: number;
  title: string;
  description: string;
  course: string;
  start: number;
  /** Null for a deadline. */
  end: number | null;
}

export interface CalendarPage {
  events: PageEvent[];
  /** Entries left out because their date made no sense. */
  unreadable: number;
}

/** The "upcoming events" and "day" pages of the calendar. */
export function readCalendarPage(
  nodes: Nodes,
  site: MoodleSite,
  now: number,
): CalendarPage | null {
  const isCalendar = find(
    nodes,
    (element) =>
      hasClass(element, "calendarwrapper") || hasClass(element, "eventlist"),
  );
  if (!isCalendar) return null;
  const events: PageEvent[] = [];
  let unreadable = 0;
  const blocks = findAll(
    nodes,
    ({ attribs }) => attribs["data-type"] === "event",
  );
  for (const block of blocks) {
    const id = Number(block.attribs["data-event-id"]);
    const cell = find(block.children, (element) => hasClass(element, "col-11"));
    const times = cell && timesOf(cell, site, now);
    const title = block.attribs["data-event-title"]?.trim();
    if (!Number.isInteger(id) || id <= 0 || !title || !times) {
      unreadable += 1;
      continue;
    }
    const description = find(block.children, (element) =>
      hasClass(element, "description-content"),
    );
    const course = find(block.children, ({ name, attribs }) => {
      const url = name === "a" ? pageAt(site, attribs.href) : null;
      return url !== null && site.pathOf(url) === "/course/view.php";
    });
    events.push({
      id,
      title,
      description: textOf(description),
      course: textOf(course, "line"),
      ...times,
    });
  }
  return { events, unreadable };
}

export interface CalendarMonth {
  /** Each day of the month, with the dates that start on it. */
  days: { time: number; ids: number[] }[];
}

/** The month of the calendar: every date of it, but without its times. */
export function readCalendarMonth(nodes: Nodes): CalendarMonth | null {
  if (!find(nodes, (element) => hasClass(element, "calendarmonth")))
    return null;
  const cells = findAll(
    nodes,
    ({ attribs }) => attribs["data-day-timestamp"] !== undefined,
  );
  const days = cells.flatMap(({ attribs, children }) => {
    const time = Number(attribs["data-day-timestamp"]);
    const ids = findAll(
      children,
      (element) => element.attribs["data-event-id"] !== undefined,
    ).map((element) => Number(element.attribs["data-event-id"]));
    return time > 0 ? [{ time, ids: ids.filter((id) => id > 0) }] : [];
  });
  return days.length > 0 ? { days } : null;
}

const CLOCK = /(\d{1,2})[:h](\d\d)(?:\s*([ap])\.?\s?m\.?)?/gi;
const DAY_S = 86_400;

/**
 * Moodle only writes some instants for machines, in its links to a day. The
 * others are read from the times it shows, in the time zone of the account.
 */
function timesOf(
  cell: HtmlElement,
  site: MoodleSite,
  now: number,
): Pick<PageEvent, "start" | "end"> | null {
  const links = findAll(cell.children, ({ name }) => name === "a").flatMap(
    (link) => {
      const url = pageAt(site, link.attribs.href);
      const time = url && numberIn(url, "time");
      return time ? [{ time, text: htmlToLine(link.children) }] : [];
    },
  );
  const [first, second] = links;
  if (!first) return null;
  if (second) return { start: first.time, end: second.time };
  const text = htmlToLine(cell.children);
  const arrow = text.indexOf("»");
  if (arrow < 0) return { start: first.time, end: null };
  const [from, to] = [...text.matchAll(CLOCK)].slice(-2).map(minutesOf);
  if (from === undefined || to === undefined) return null;
  const end = first.time;
  // Both on one day, and the link gives its end.
  if (text.indexOf(first.text) < arrow) {
    return { start: end - ((to - from + 1440) % 1440) * 60, end };
  }
  // Started today, ends another day.
  const offset = ((to - Math.floor(end / 60) + 1440 * 2000 + 720) % 1440) - 720;
  const today = Math.floor((now / 1000 + offset * 60) / DAY_S);
  return { start: today * DAY_S + (from - offset) * 60, end };
}

function minutesOf([, hour, minute, half]: RegExpMatchArray): number {
  const hours = half
    ? (Number(hour) % 12) + (half.toLowerCase() === "p" ? 12 : 0)
    : Number(hour);
  return hours * 60 + Number(minute);
}
