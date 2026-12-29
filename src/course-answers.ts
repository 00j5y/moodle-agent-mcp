import { randomBytes } from "node:crypto";
import { clean, cleanLines } from "./cleaning.ts";
import type {
  Course,
  Item,
  ItemDate,
  MoodleFile,
  Section,
} from "./course-model.ts";
import { READABLE } from "./course-model.ts";
import { type Found, type Reading, shownName } from "./courses.ts";
import type { Messages } from "./messages.ts";
import type { TimeZone } from "./timezone.ts";

/** What an agent can read at once without losing the thread, or its budget. */
const MAX_LENGTH = 20_000;
const MAX_COURSES = 200;
const MAX_SECTIONS = 200;
const MAX_FILES = 200;
const MAX_DATES = 10;
const MAX_NAME = 200;
const MAX_TEXT = 500;

/** Turns what Moodle says about courses into what an agent reads. */
export class CourseAnswers {
  readonly #messages: Messages;
  readonly #zone: TimeZone;
  readonly #now: number;

  constructor(messages: Messages, zone: TimeZone, now: number) {
    this.#messages = messages;
    this.#zone = zone;
    this.#now = now;
  }

  courses({ answer: courses }: Found<Course[]>): string {
    const { noCourses, noCourseDates, hiddenCourse } = this.#messages;
    const isDated = courses.some(({ start, end }) => start || end);
    return this.#json({
      message: courses.length === 0 ? noCourses : undefined,
      note: courses.length > 0 && !isDated ? noCourseDates : undefined,
      courses: courses.slice(0, MAX_COURSES).map((course) => ({
        id: course.id,
        name: clean(course.name, MAX_NAME),
        shortName: clean(course.shortName, MAX_NAME) || undefined,
        period: this.#period(course),
        start: this.#date(course.start),
        end: this.#date(course.end),
        hidden: course.isHidden ? hiddenCourse : undefined,
      })),
      notShown: rest(courses, MAX_COURSES),
    });
  }

  #period({ start, end }: Course): string | undefined {
    const { past, current, future } = this.#messages.periods;
    if (end !== null && end <= this.#now) return past;
    if (start !== null) return start > this.#now ? future : current;
    return end === null ? undefined : current;
  }

  /** As many whole sections as an answer can hold, and the names of others. */
  course({ answer: sections, site }: Found<Section[]>, course: number): string {
    const { emptyCourse, askSection } = this.#messages;
    let left = MAX_LENGTH;
    const shown = sections.slice(0, MAX_SECTIONS).map((section) => {
      const { items, isLoaded } = section;
      const name = this.#section(section);
      const whole = { ...name, items: items.map((item) => this.#item(item)) };
      const length = JSON.stringify(whole).length;
      if (isLoaded && length <= left) {
        left -= length;
        return whole;
      }
      // Once one is left out, the next ones are too: the order stays clear.
      if (isLoaded) left = 0;
      return {
        ...name,
        summary: undefined,
        itemsNotShown: isLoaded ? items.length : undefined,
        next: askSection(section.number),
      };
    });
    return this.#json({
      course,
      address: site.page(`/course/view.php?id=${course}`).href,
      message: sections.length === 0 ? emptyCourse : undefined,
      sections: shown,
      notShown: rest(sections, MAX_SECTIONS),
    });
  }

  section(
    { answer: sections, site }: Found<Section[]>,
    course: number,
    number: number,
    part: number,
  ): string {
    const section = sections.find((section) => section.number === number);
    const items = (section?.items ?? []).map((item) => this.#item(item));
    const parts = packed(items, (item) => JSON.stringify(item).length);
    return this.#json({
      course,
      address: site.page(`/course/view.php?id=${course}`).href,
      ...(section && this.#section(section)),
      ...this.#parts(part, parts.length),
      items: parts[part - 1] ?? [],
      sectionsInside: sections
        .filter(({ parent }) => parent === number)
        .map((inside) => this.#section(inside)),
    });
  }

  #section(section: Section) {
    return {
      section: section.number,
      name: clean(section.name, MAX_NAME),
      insideSection: section.parent ?? undefined,
      hidden: section.isHidden || undefined,
      restriction: clean(section.restriction, MAX_TEXT) || undefined,
      summary: clean(section.summary, MAX_TEXT) || undefined,
    };
  }

  #item(item: Item) {
    const { unread } = this.#messages;
    const isKnown = READABLE.includes(item.type);
    const files = item.type === "folder" ? item.files : null;
    return {
      ...this.#name(item),
      readable: isKnown && item.isOpen,
      reason: item.isOpen ? undefined : unread.restricted,
      hidden: item.isHidden || undefined,
      restriction: clean(item.restriction, MAX_TEXT) || undefined,
      text: clean(item.text, MAX_TEXT) || undefined,
      dates: this.#dates(item.dates),
      files: files ? files.length : undefined,
    };
  }

  #name({ id, type, name }: Item) {
    return { id, type, name: clean(name, MAX_NAME) };
  }

  /**
   * First what the connector says, then the text of the document apart,
   * between two lines that its author could not guess.
   */
  reading({ answer, site }: Found<Reading>, course: number, part: number) {
    const { item, opened, file, document, unread } = answer;
    const { documentNotice, documentCut, noInstructions } = this.#messages;
    const mark = randomBytes(8).toString("hex");
    const pages = (
      document?.pages ?? (file || unread ? [] : [opened?.text ?? ""])
    ).map(cleanLines);
    const pieces = pages.flatMap((text, index) =>
      cut(text).map((text) => ({ page: index + 1, text })),
    );
    const parts = packed(pieces, ({ text }) => text.length);
    const chosen = parts[part - 1] ?? [];
    const isNumbered = document?.numbered === true;
    const empty = pages.flatMap((text, index) => (text ? [] : [index + 1]));
    const files = file ? [] : (opened?.files ?? []);
    const address =
      item.type === "label"
        ? `/course/view.php?id=${course}`
        : `/mod/${item.type}/view.php?id=${item.id}`;
    const header = this.#json(
      {
        item: this.#name(item),
        file: file ? shownName(file) : undefined,
        address: site.page(address).href,
        message: unread
          ? this.#messages.unread[unread]
          : !file && parts.length === 0 && files.length === 0
            ? noInstructions
            : undefined,
        restriction: clean(item.restriction, MAX_TEXT) || undefined,
        dates: this.#dates(opened?.dates ?? []),
        ...(parts.length > 0 && this.#parts(part, parts.length)),
        pages: isNumbered ? document.total : undefined,
        pagesWithoutText:
          isNumbered && empty.length > 0 ? ranges(empty) : undefined,
        warning: document?.isCut ? documentCut : undefined,
        ...this.#files(files),
      },
      chosen.length > 0 ? documentNotice(mark) : undefined,
    );
    if (chosen.length === 0) return [header];
    const text = chosen.flatMap(({ page, text }) =>
      isNumbered ? [`[${mark} page ${page}]`, text] : [text],
    );
    return [header, [`[${mark} start]`, ...text, `[${mark} end]`].join("\n")];
  }

  #files(files: MoodleFile[]) {
    if (files.length === 0) return {};
    return {
      files: files.slice(0, MAX_FILES).map(shownName),
      filesNotShown: rest(files, MAX_FILES),
      toReadOne: this.#messages.askFile,
    };
  }

  #parts(part: number, parts: number) {
    if (parts <= 1 && part === 1) return {};
    const { askPart, noSuchPart } = this.#messages;
    return {
      part,
      parts,
      next: part < parts ? askPart(part + 1) : undefined,
      message: part > parts ? noSuchPart(parts) : undefined,
    };
  }

  #dates(dates: ItemDate[]): string[] | undefined {
    if (dates.length === 0) return undefined;
    return dates.slice(0, MAX_DATES).map((date) => {
      if (typeof date === "string") return clean(date, MAX_NAME);
      return `${clean(date.label, MAX_NAME)} ${this.#zone.toIso(date.at)}`;
    });
  }

  #date(instant: number | null): string | undefined {
    return instant === null ? undefined : this.#zone.toIso(instant);
  }

  #json(content: object, notice = this.#messages.dataNotice): string {
    return JSON.stringify({ notice, ...content }, null, 1);
  }
}

function rest(list: unknown[], shown: number): number | undefined {
  return Math.max(0, list.length - shown) || undefined;
}

/** In order, as many as each part can hold, and at least one. */
function packed<T>(pieces: T[], lengthOf: (piece: T) => number): T[][] {
  const parts: T[][] = [];
  let left = 0;
  for (const piece of pieces) {
    const length = lengthOf(piece);
    if (length > left || parts.length === 0) {
      parts.push([]);
      left = MAX_LENGTH;
    }
    parts.at(-1)?.push(piece);
    left -= length;
  }
  return parts;
}

/** Pieces that fit in a part, between two lines or two words if possible. */
function cut(text: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (text.length - start > MAX_LENGTH) {
    const piece = text.slice(start, start + MAX_LENGTH);
    const half = MAX_LENGTH / 2;
    const gaps = [piece.lastIndexOf("\n"), piece.lastIndexOf(" ")];
    let end = gaps.find((gap) => gap > half) ?? MAX_LENGTH;
    // Never between the two halves of a character.
    if (/[\ud800-\udbff]/.test(piece[end - 1] ?? "")) end -= 1;
    pieces.push(piece.slice(0, end));
    start += end;
  }
  const last = text.slice(start);
  return last.trim() ? [...pieces, last] : pieces;
}

/** "1-3, 7" */
function ranges(numbers: number[]): string {
  const found: [number, number][] = [];
  for (const number of numbers) {
    const last = found.at(-1);
    if (last && last[1] === number - 1) last[1] = number;
    else found.push([number, number]);
  }
  const texts = found.map(([from, to]) =>
    from === to ? from : `${from}-${to}`,
  );
  return clean(texts.join(", "), MAX_TEXT);
}
