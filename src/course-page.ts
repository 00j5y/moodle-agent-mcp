import type {
  Course,
  Item,
  MoodleFile,
  Opened,
  Section,
} from "./course-model.ts";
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
import { fileAt } from "./moodle-file.ts";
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
  const files = type === "folder" ? filesIn(element.children, site, type) : [];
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
    isOpen: link !== null || type === "label" || files.length > 0,
    restriction: textOf(inside(isRestriction), "line"),
    text: textOf(inside((inner) => hasClass(inner, "activity-altcontent"))),
    dates: readDates(element.children),
    files: files.length > 0 ? files : null,
  };
}

/** The file that the page of a document shows or links to. */
export function readResource(nodes: Nodes, site: MoodleSite): Opened | null {
  const files = filesIn(contentOf(nodes), site, "resource");
  return files[0] ? { text: "", dates: [], files: files.slice(0, 1) } : null;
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
    files: filesIn(box.children, site, "page"),
  };
}

export function readFolder(nodes: Nodes, site: MoodleSite): Opened | null {
  const content = contentOf(nodes);
  const files = filesIn(content, site, "folder");
  const isFolder = find(
    content,
    ({ attribs }) =>
      /^folder_tree/.test(attribs.id ?? "") ||
      /foldertree/.test(attribs.class ?? ""),
  );
  return files.length > 0 || isFolder ? { text: "", dates: [], files } : null;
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
    files: intro ? filesIn(intro.children, site, "assign") : [],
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

/** Each file once, in the order of the page. */
function filesIn(nodes: Nodes, site: MoodleSite, type: string): MoodleFile[] {
  const files = new Map<string, MoodleFile>();
  for (const element of findAll(nodes, () => true)) {
    // The description of a document can link to another one.
    if (type === "resource" && (isIntro(element) || closest(element, isIntro)))
      continue;
    const { href, src, data } = element.attribs;
    for (const address of [href, src, data]) {
      const file = address && fileAt(site, type, address);
      if (file && !files.has(file.path)) files.set(file.path, file);
    }
  }
  return [...files.values()];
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

export function numberIn(url: URL, name: string): number | null {
  const value = url.searchParams.get(name) ?? "";
  return /^\d{1,15}$/.test(value) ? Number(value) : null;
}
