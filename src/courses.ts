import { createHash } from "node:crypto";
import { clean } from "./cleaning.ts";
import type { Connections } from "./connections.ts";
import {
  type Course,
  type FileRefusal,
  type Item,
  type MoodleFile,
  type Opened,
  READABLE,
  type Section,
  type Way,
} from "./course-model.ts";
import type { Extracted, Refusal } from "./document-text.ts";
import { extractText } from "./documents.ts";
import { formatOf } from "./formats.ts";
import { KeyWay } from "./key-way.ts";
import { Memory } from "./memory.ts";
import type { Pace } from "./pace.ts";
import { Problem } from "./problem.ts";
import { SessionWay } from "./session-way.ts";
import { MoodleSite } from "./site.ts";

/** Long enough for a conversation, short enough to see what changes. */
const LASTS_MS = 15 * 60_000;
const MAX_PAGES = 60;
/** Each can be a whole book. */
const MAX_DOCUMENTS = 8;
const MAX_NAME = 500;

/** What another way may still give when this one does not. Not an outage. */
const NOT_THIS_WAY = [
  "keyRefused",
  "keyBlocked",
  "keyNotEnough",
  "serviceDisabled",
  "moodleError",
  "notMoodle",
  "pageUnknown",
  "siteMoved",
  "notAllowed",
];
/** Moodle's words for "there is no such thing for this account". */
const NOTHING_THERE = [
  "invalidrecord",
  "invalidrecordunknown",
  "invalidcourseid",
  "invalidcoursemodule",
  "errorcoursecontextnotvalid",
  "requireloginerror",
  "nopermissions",
  "filenotfound",
];

/** Why there is nothing to read, when that is not a failure. */
export type Unread =
  | FileRefusal
  | Refusal
  | "notRead"
  | "restricted"
  | "unsupported"
  | "noSuchFile";

export interface Reading {
  item: Item;
  opened: Opened | null;
  /** The document that was read, or should have been. */
  file: MoodleFile | null;
  document: Extracted | null;
  unread: Unread | null;
}

/** Whatever the way: neither gives the files of a folder in the same order. */
function inOrder(opened: Opened): Opened {
  const { compare } = new Intl.Collator("en", { numeric: true });
  const files = opened.files.toSorted((a, b) => compare(a.name, b.name));
  return { ...opened, files };
}

/** The name that agents see, and give back to choose this file. */
export function shownName(
  { name }: MoodleFile,
  hide?: (text: string) => string,
): string {
  return clean(name, MAX_NAME, hide);
}

/** An answer, with the site it comes from. */
export interface Found<T> {
  site: MoodleSite;
  answer: T;
}

interface Source {
  site: MoodleSite;
  way: Way;
  /** Changes with the account: nothing is kept from one to the next. */
  id: string;
}

/**
 * The user's courses, by the Moodle key when it is enough, otherwise by the
 * session. Nothing is opened unless somebody asks for it.
 */
export class Courses {
  readonly #connections: Connections;
  readonly #pace: Pace;
  readonly #sources = new Map<string, Source>();
  readonly #pages = new Memory(MAX_PAGES, LASTS_MS);
  readonly #documents = new Memory(MAX_DOCUMENTS, LASTS_MS);

  constructor(connections: Connections, pace: Pace) {
    this.#connections = connections;
    this.#pace = pace;
  }

  list(): Promise<Found<Course[]>> {
    return this.#ask((source) => this.#list(source));
  }

  /** With `section`, this one at least is complete. */
  content(course: number, section?: number): Promise<Found<Section[]>> {
    return this.#ask(async (source) => {
      const sections = await this.#content(source, course);
      if (section === undefined) return sections;
      const known = sections.find(({ number }) => number === section);
      if (known?.isLoaded) return sections;
      const alone = await this.#content(source, course, section);
      const found = alone.find(({ number }) => number === section);
      if (!found) throw new Problem("unknownSection");
      return known
        ? sections.map((other) => (other === known ? found : other))
        : [...sections, found];
    });
  }

  read(course: number, id: number, name?: string): Promise<Found<Reading>> {
    return this.#ask(async (source) => {
      const item = await this.#find(source, course, id);
      const nothing = { item, opened: null, file: null, document: null };
      if (!READABLE.includes(item.type)) {
        return { ...nothing, unread: "notRead" };
      }
      if (!item.isOpen) return { ...nothing, unread: "restricted" };
      const opened = await this.#pages.get(
        `${source.id} open ${course} ${id}`,
        async () => inOrder(await source.way.open(course, item)),
      );
      // The other types have a text, or a list to choose from.
      const file =
        name === undefined
          ? item.type === "resource" && opened.files[0]
          : opened.files.find((file) => shownName(file) === name.trim());
      if (!file) {
        const unread = name === undefined ? null : "noSuchFile";
        return { ...nothing, opened, unread };
      }
      const read = await this.#documents.get(
        `${source.id} file ${file.path}`,
        () => this.#document(source.way, file),
      );
      const isRead = typeof read !== "string";
      return {
        item,
        opened,
        file,
        document: isRead ? read : null,
        unread: isRead ? null : read,
      };
    });
  }

  #list({ way, id }: Source): Promise<Course[]> {
    return this.#pages.get(`${id} courses`, () => way.courses());
  }

  #content({ way, id }: Source, course: number, section?: number) {
    return this.#pages.get(`${id} course ${course} ${section ?? ""}`, () =>
      way.content(course, section),
    );
  }

  /** Never opens an address made of a number that no course page gave. */
  async #find(source: Source, course: number, id: number): Promise<Item> {
    const sections = await this.#content(source, course);
    const others = sections
      .filter(({ isLoaded }) => !isLoaded)
      .map(({ number }) =>
        this.#pages.peek<Section[]>(`${source.id} course ${course} ${number}`),
      );
    const known = [sections, ...(await Promise.all(others))];
    const item = known
      .flatMap((sections) => sections ?? [])
      .flatMap(({ items }) => items)
      .find((item) => item.id === id);
    if (!item) throw new Problem("unknownItem");
    return item;
  }

  async #document(way: Way, file: MoodleFile): Promise<Extracted | Unread> {
    const format = formatOf(file.name);
    if (!format) return "unsupported";
    const data = await way.download(file);
    if (typeof data === "string") return data;
    const extraction = await extractText(data, format);
    return "refused" in extraction ? extraction.refused : extraction;
  }

  /** The agent does not choose: the answer is the same either way. */
  async #ask<T>(question: (source: Source) => Promise<T>): Promise<Found<T>> {
    let problem = new Problem("coursesNotSet");
    for (const source of await this.#ways()) {
      try {
        return { site: source.site, answer: await question(source) };
      } catch (error) {
        if (!(error instanceof Problem)) throw error;
        if (!NOT_THIS_WAY.includes(error.code)) throw error;
        problem = NOTHING_THERE.includes(error.detail)
          ? new Problem("notAllowed")
          : error;
      }
    }
    throw problem;
  }

  async #ways(): Promise<Source[]> {
    const { session, key } = await this.#connections.vault.read();
    const sources: Source[] = [];
    const isRefused = key?.health.problem?.code === "keyRefused";
    if (key && !isRefused) {
      const hash = createHash("sha256").update(key.token).digest("hex");
      sources.push(
        this.#source(`key ${key.site} ${hash}`, key.site, (site) => {
          return new KeyWay(site, key.token, this.#connections, this.#pace);
        }),
      );
    }
    // The numbers of one site mean nothing on another.
    if (session && (sources.length === 0 || session.site === key?.site)) {
      const id = `session ${session.site} ${session.signedInAt}`;
      sources.push(
        this.#source(id, session.site, (site) => {
          return new SessionWay(site, session, this.#connections, this.#pace);
        }),
      );
    }
    if (sources.length === 0 && isRefused) throw new Problem("keyRefused");
    return sources;
  }

  #source(id: string, address: string, open: (site: MoodleSite) => Way) {
    let source = this.#sources.get(id);
    if (!source) {
      const site = new MoodleSite(address);
      source = { id, site, way: open(site) };
      this.#sources.set(id, source);
    }
    return source;
  }
}
