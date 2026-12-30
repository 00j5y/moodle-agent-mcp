import { randomBytes } from "node:crypto";
import { clean, cleanLines, isCut } from "./cleaning.ts";
import type { Course, Item, ItemDate, Section } from "./course-model.ts";
import { READABLE } from "./course-model.ts";
import { type Found, type Reading, shownName } from "./courses.ts";
import type { Messages } from "./messages.ts";
import type { TimeZone } from "./timezone.ts";

/** What an agent can read at once without losing the thread, or its budget. */
const MAX_LENGTH = 20_000;
/** For the number of a part, and what to do to get another. */
const PART_LENGTH = 400;
/** For the line that gives the number of a page. */
const MARK_LENGTH = 40;
const MAX_DATES = 10;
const MAX_DATE = 200;
/** As many as Moodle itself can keep: no real name is cut. */
const MAX_NAME = 1333;
/** For a text beside others. When it is longer, the answer says so. */
const MAX_TEXT = 500;
/** For a piece of a text given whole. JSON can write it twice as long. */
const MAX_PIECE = 4000;

/** What teachers write beside a name, and that can be long. */
const TEXTS = ["restriction", "summary", "text"] as const;
type Texts = { [field in (typeof TEXTS)[number]]?: string | undefined };

/** Turns what Moodle says about courses into what an agent reads. */
export class CourseAnswers {
  readonly #messages: Messages;
  readonly #zone: TimeZone;
  readonly #now: number;
  readonly #hide: (text: string) => string;

  /** `hide` takes the user's secrets out of a text that repeats them. */
  constructor(
    messages: Messages,
    zone: TimeZone,
    now: number,
    hide = (text: string) => text,
  ) {
    this.#messages = messages;
    this.#zone = zone;
    this.#now = now;
    this.#hide = hide;
  }

  courses({ answer: courses }: Found<Course[]>, part = 1): string {
    const { noCourses, noCourseDates, hiddenCourse } = this.#messages;
    const isDated = courses.some(({ start, end }) => start || end);
    const header = {
      message: courses.length === 0 ? noCourses : undefined,
      note: courses.length > 0 && !isDated ? noCourseDates : undefined,
    };
    const shown = courses.map((course) => ({
      id: course.id,
      name: this.#clean(course.name, MAX_NAME),
      shortName: this.#clean(course.shortName, MAX_NAME) || undefined,
      period: this.#period(course),
      start: this.#date(course.start),
      end: this.#date(course.end),
      hidden: course.isHidden ? hiddenCourse : undefined,
    }));
    const parts = packed(shown, lengthOf, this.#room(header));
    return this.#json({
      ...header,
      ...this.#parts(part, parts.length),
      courses: parts[part - 1] ?? [],
    });
  }

  #period({ start, end }: Course): string | undefined {
    const { past, current, future } = this.#messages.periods;
    if (end !== null && end <= this.#now) return past;
    if (start !== null) return start > this.#now ? future : current;
    return end === null ? undefined : current;
  }

  /** The names of all sections, and as many whole ones as an answer can hold. */
  course(
    { answer: sections, site }: Found<Section[]>,
    course: number,
    part = 1,
  ): string {
    const { emptyCourse, askSection, textsCut } = this.#messages;
    const header = {
      course,
      address: site.page(`/course/view.php?id=${course}`).href,
      message: sections.length === 0 ? emptyCourse : undefined,
    };
    const outlines = sections.map((section) => {
      const { number, items, isLoaded } = section;
      const outline = {
        ...this.#section(section),
        summary: undefined,
        cut: undefined,
        itemsNotShown: isLoaded ? items.length : undefined,
        next: askSection(number),
      };
      return { section, outline, length: lengthOf(outline) };
    });
    const room = this.#room(header);
    const parts = packed(outlines, ({ length }) => length, room);
    const chosen = parts[part - 1] ?? [];
    let left = chosen.reduce((left, { length }) => left - length, room);
    const shown = chosen.map(({ section, outline, length }) => {
      if (!section.isLoaded || left <= 0) return outline;
      const items = section.items.map((item) => this.#item(item));
      const outside = this.#section(section);
      const cut = items.some(hasCut) ? textsCut(section.number) : outside.cut;
      const whole = { ...outside, cut, items };
      const longer = lengthOf(whole) - length;
      // Once one is left out, the next ones are too: the order stays clear.
      left = longer <= left ? left - longer : 0;
      return left > 0 ? whole : outline;
    });
    return this.#json({
      ...header,
      ...this.#parts(part, parts.length),
      sections: shown,
    });
  }

  section(
    { answer: sections, site }: Found<Section[]>,
    course: number,
    number: number,
    part: number,
  ): string {
    const section = sections.find((section) => section.number === number);
    const inside = sections.filter(({ parent }) => parent === number);
    const shown = section && this.#section(section);
    const pieces = [
      ...(section ? this.#whole({ section: number }, section, shown) : []),
      ...(section?.items ?? []).flatMap((source) => {
        const item = this.#item(source);
        return [{ item }, ...this.#whole({ item: item.id }, source, item)];
      }),
      ...inside.map((section) => ({ inside: this.#section(section) })),
    ];
    const isAnyCut = pieces.some((piece) => "long" in piece);
    const header = {
      course,
      address: site.page(`/course/view.php?id=${course}`).href,
      ...shown,
      cut: isAnyCut ? this.#messages.textsWhole : undefined,
    };
    const parts = packed(
      pieces,
      (piece) => Math.max(...Object.values(piece).map(lengthOf)),
      this.#room(header),
    );
    const chosen = parts[part - 1] ?? [];
    return this.#json({
      ...header,
      ...this.#parts(part, parts.length),
      items: chosen.flatMap((piece) => ("item" in piece ? piece.item : [])),
      longTexts: isAnyCut
        ? chosen.flatMap((piece) => ("long" in piece ? piece.long : []))
        : undefined,
      sectionsInside: chosen.flatMap((piece) =>
        "inside" in piece ? piece.inside : [],
      ),
    });
  }

  /** Every text of a section or an item that is cut beside the others. */
  #whole(owner: object, source: Texts, shown: Texts = {}) {
    return TEXTS.flatMap((field) => {
      if (!isCut(shown[field] ?? "", MAX_TEXT)) return [];
      const text = this.#hide(cleanLines(source[field] ?? ""));
      const pieces = cut(text, MAX_PIECE);
      const count = pieces.length > 1 ? pieces.length : undefined;
      return pieces.map((text, index) => ({
        long: {
          ...owner,
          field,
          piece: count && index + 1,
          pieces: count,
          text,
        },
      }));
    });
  }

  #section(section: Section) {
    const texts = {
      restriction: this.#clean(section.restriction, MAX_TEXT) || undefined,
      summary: this.#clean(section.summary, MAX_TEXT) || undefined,
    };
    const { textsCut } = this.#messages;
    return {
      section: section.number,
      name: this.#clean(section.name, MAX_NAME),
      insideSection: section.parent ?? undefined,
      hidden: section.isHidden || undefined,
      ...texts,
      cut: hasCut(texts) ? textsCut(section.number) : undefined,
    };
  }

  #item(item: Item) {
    const { unread, fileRefused } = this.#messages;
    const isKnown = READABLE.includes(item.type);
    const files = item.type === "folder" ? item.files : null;
    return {
      ...this.#name(item),
      readable: isKnown && item.isOpen,
      reason: item.isOpen ? undefined : unread.restricted,
      hidden: item.isHidden || undefined,
      restriction: this.#clean(item.restriction, MAX_TEXT) || undefined,
      text: this.#clean(item.text, MAX_TEXT) || undefined,
      dates: this.#dates(item.dates),
      files: files ? files.length : undefined,
      filesNotShown: files && item.hasRefusedFile ? fileRefused : undefined,
    };
  }

  #name({ id, type, name }: Item) {
    return { id, type, name: this.#clean(name, MAX_NAME) };
  }

  /**
   * First what the connector says, then the text of the document apart,
   * between two lines that its author could not guess.
   */
  reading({ answer, site }: Found<Reading>, course: number, part: number) {
    const { item, opened, file, document, unread } = answer;
    const { documentNotice, documentCut, noInstructions, askFile } =
      this.#messages;
    const isAnyRefused = !file && opened?.hasRefusedFile === true;
    const restriction = this.#clean(item.restriction, MAX_TEXT) || undefined;
    const mark = randomBytes(8).toString("hex");
    const pages = (
      document?.pages ?? (file || unread ? [] : [opened?.text ?? ""])
    ).map((text) => this.#hide(cleanLines(text)));
    const isNumbered = document?.numbered === true;
    const empty = pages.flatMap((text, index) => (text ? [] : [index + 1]));
    const files = file
      ? []
      : (opened?.files ?? []).map((file) => shownName(file, this.#hide));
    const address =
      item.type === "label"
        ? `/course/view.php?id=${course}`
        : `/mod/${item.type}/view.php?id=${item.id}`;
    const hasText = pages.some((text) => text);
    const header = {
      item: this.#name(item),
      file: file ? shownName(file, this.#hide) : undefined,
      address: site.page(address).href,
      message: unread
        ? this.#messages.unread[unread]
        : !file && !hasText && files.length === 0 && !isAnyRefused
          ? noInstructions
          : undefined,
      restriction,
      cut: hasCut({ restriction }) ? this.#messages.restrictionCut : undefined,
      dates: this.#dates(opened?.dates ?? []),
      pages: isNumbered ? document.total : undefined,
      pagesWithoutText:
        isNumbered && empty.length > 0 ? ranges(empty) : undefined,
      warning: document?.isCut ? documentCut : undefined,
      toReadOne: files.length > 0 ? askFile : undefined,
      filesNotShown: isAnyRefused ? this.#messages.fileRefused : undefined,
    };
    const room = this.#room(header, documentNotice(mark));
    const pieces = [
      ...pages.flatMap((text, index) =>
        cut(text, room - MARK_LENGTH).map((text) => ({
          page: index + 1,
          text,
          file: null,
        })),
      ),
      ...files.map((file) => ({ page: 0, text: null, file })),
    ];
    const parts = packed(
      pieces,
      ({ text, file }) =>
        text === null ? lengthOf(file) : text.length + MARK_LENGTH,
      room,
    );
    const chosen = parts[part - 1] ?? [];
    const lines = chosen.flatMap(({ page, text }) => {
      if (text === null) return [];
      return isNumbered ? [`[${mark} page ${page}]`, text] : [text];
    });
    const shown = chosen.flatMap(({ file }) => file ?? []);
    const told = this.#json(
      {
        ...header,
        ...(parts.length > 0 && this.#parts(part, parts.length)),
        files: shown.length > 0 ? shown : undefined,
        filesInOtherParts: files.length - shown.length || undefined,
      },
      lines.length > 0 ? documentNotice(mark) : undefined,
    );
    if (lines.length === 0) return [told];
    return [told, [`[${mark} start]`, ...lines, `[${mark} end]`].join("\n")];
  }

  #parts(part: number, parts: number) {
    if (parts <= 1 && part === 1) return {};
    const { askPart, noSuchPart } = this.#messages;
    return {
      part,
      parts,
      next: part < parts ? askPart(part + 1) : undefined,
      message: part > parts ? noSuchPart(Math.max(parts, 1)) : undefined,
    };
  }

  #dates(dates: ItemDate[]): string[] | undefined {
    if (dates.length === 0) return undefined;
    return dates.slice(0, MAX_DATES).map((date) => {
      if (typeof date === "string") return this.#clean(date, MAX_DATE);
      return `${this.#clean(date.label, MAX_DATE)} ${this.#zone.toIso(date.at)}`;
    });
  }

  #date(instant: number | null): string | undefined {
    return instant === null ? undefined : this.#zone.toIso(instant);
  }

  #clean(text: string, maxLength: number): string {
    return clean(text, maxLength, this.#hide);
  }

  /** What an answer can still hold once this is in it. */
  #room(header: object, notice?: string): number {
    return MAX_LENGTH - this.#json(header, notice).length - PART_LENGTH;
  }

  #json(content: object, notice = this.#messages.dataNotice): string {
    return JSON.stringify({ notice, ...content }, null, 1);
  }
}

/** Whether one of the texts shown was cut. */
function hasCut(shown: Texts): boolean {
  return TEXTS.some((field) => isCut(shown[field] ?? "", MAX_TEXT));
}

/** Of an element of a list, with its indentation: every line has some. */
function lengthOf(piece: unknown): number {
  return JSON.stringify([[piece]], null, 1).length;
}

/** In order, as many as each part can hold, and at least one. */
function packed<T>(
  pieces: T[],
  lengthOf: (piece: T) => number,
  room: number,
): T[][] {
  const parts: T[][] = [];
  let left = 0;
  for (const piece of pieces) {
    const length = lengthOf(piece);
    if (length > left || parts.length === 0) {
      parts.push([]);
      left = room;
    }
    parts.at(-1)?.push(piece);
    left -= length;
  }
  return parts;
}

/** Pieces that fit in a part, between two lines or two words if possible. */
function cut(text: string, max: number): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (text.length - start > max) {
    const piece = text.slice(start, start + max);
    const half = max / 2;
    const gaps = [piece.lastIndexOf("\n"), piece.lastIndexOf(" ")];
    let end = gaps.find((gap) => gap > half) ?? max;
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
