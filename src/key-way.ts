import * as z from "zod";
import type { Connections } from "./connections.ts";
import type {
  Course,
  FileRefusal,
  Item,
  ItemDate,
  MoodleFile,
  Opened,
  Section,
  Way,
} from "./course-model.ts";
import { htmlToLine, htmlToText, parseHtml } from "./html.ts";
import { DOWNLOAD, get } from "./http.ts";
import { addressOf, fileAt } from "./moodle-file.ts";
import { callMoodle, type ReadFunction, refusalProblem } from "./moodle-key.ts";
import type { Pace } from "./pace.ts";
import { Problem } from "./problem.ts";
import type { MoodleSite } from "./site.ts";

// Only the fields that are used: Moodle adds others with each version, and
// some of them are about the student or other people.

const siteInfo = z.object({
  userid: z.number(),
  downloadfiles: z.number().optional(),
  functions: z.array(z.object({ name: z.string() })),
});
type SiteInfo = z.infer<typeof siteInfo>;

const text = z.string().nullish();
const courses = z.array(
  z.object({
    id: z.number(),
    fullname: z.string(),
    displayname: text,
    shortname: text,
    visible: z.number().nullish(),
    startdate: z.number().nullish(),
    enddate: z.number().nullish(),
  }),
);
const file = z.object({ type: text, filename: text, fileurl: text });
type FileEntry = z.infer<typeof file>;

const module = z.object({
  id: z.number(),
  instance: z.number().nullish(),
  modname: z.string(),
  name: z.string(),
  visible: z.number().nullish(),
  uservisible: z.boolean().nullish(),
  availabilityinfo: text,
  description: text,
  dates: z
    .array(z.object({ label: z.string(), timestamp: z.number() }))
    .nullish(),
  contents: z.array(file).nullish(),
});
const sections = z.array(
  z.object({
    name: z.string(),
    section: z.number().nullish(),
    summary: text,
    visible: z.number().nullish(),
    uservisible: z.boolean().nullish(),
    availabilityinfo: text,
    component: text,
    itemid: z.number().nullish(),
    modules: z.array(module),
  }),
);
const assignments = z.object({
  courses: z.array(
    z.object({
      assignments: z.array(
        z.object({
          cmid: z.number(),
          intro: text,
          introfiles: z.array(file).nullish(),
          introattachments: z.array(file).nullish(),
        }),
      ),
    }),
  ),
});
const fileError = z.object({ error: z.string(), errorcode: z.string() });

/** Uses the functions that Moodle offers to those who have a key. */
export class KeyWay implements Way {
  readonly #site: MoodleSite;
  readonly #token: string;
  readonly #connections: Connections;
  readonly #pace: Pace;
  #info: Promise<SiteInfo> | null = null;

  constructor(
    site: MoodleSite,
    token: string,
    connections: Connections,
    pace: Pace,
  ) {
    this.#site = site;
    this.#token = token;
    this.#connections = connections;
    this.#pace = pace;
  }

  async courses(): Promise<Course[]> {
    const { userid } = await this.#siteInfo();
    const found = await this.#call(courses, "core_enrol_get_users_courses", {
      userid,
      returnusercount: 0,
    });
    return found.map((course) => ({
      id: course.id,
      name: line(course.displayname || course.fullname),
      shortName: line(course.shortname),
      isHidden: course.visible === 0,
      start: instant(course.startdate),
      end: instant(course.enddate),
    }));
  }

  async content(courseid: number): Promise<Section[]> {
    const found = await this.#call(sections, "core_course_get_contents", {
      courseid,
    });
    const numbers = found.map(({ section }, index) => section ?? index);
    return found.map((section, index) => {
      // A subsection stands for one of the items of another section.
      const around =
        section.component === "mod_subsection"
          ? found.findIndex(({ modules }) =>
              modules.some(
                ({ modname, instance }) =>
                  modname === "subsection" && instance === section.itemid,
              ),
            )
          : -1;
      return {
        number: numbers[index] ?? index,
        name: line(section.name),
        summary: plain(section.summary),
        isHidden: section.visible === 0,
        restriction: line(section.availabilityinfo),
        parent: numbers[around] ?? null,
        items: section.modules
          .filter(({ modname }) => modname !== "subsection")
          .map((item) => this.#item(item)),
        isLoaded: true,
      };
    });
  }

  #item(found: z.infer<typeof module>): Item {
    const { id, modname: type, contents } = found;
    const files =
      contents &&
      this.#files(type, contents).slice(0, type === "resource" ? 1 : undefined);
    return {
      id,
      type,
      name: line(found.name),
      isHidden: found.visible === 0,
      isOpen: found.uservisible !== false,
      restriction: line(found.availabilityinfo),
      text: plain(found.description),
      dates: (found.dates ?? []).map(
        ({ label, timestamp }): ItemDate => ({
          label: line(label),
          at: timestamp * 1000,
        }),
      ),
      files: files ?? null,
    };
  }

  async open(course: number, item: Item): Promise<Opened> {
    const { id, type, text, dates } = item;
    const files = item.files ?? [];
    if (type === "label") return { text, dates, files: [] };
    if (type === "page") {
      // Its text comes last, after the files it shows.
      const page = files.at(-1);
      if (page?.name !== "index.html") throw new Problem("pageUnknown");
      const content = await this.download(page);
      if (typeof content === "string") throw new Problem("tooBig");
      return {
        text: plain(content.toString()),
        dates,
        files: files.slice(0, -1),
      };
    }
    if (type !== "assign") return { text: "", dates, files };
    const found = await this.#call(assignments, "mod_assign_get_assignments", {
      "courseids[0]": course,
    });
    const assignment = found.courses
      .flatMap((course) => course.assignments)
      .find(({ cmid }) => cmid === id);
    if (!assignment) throw new Problem("moodleError");
    const { intro, introfiles, introattachments } = assignment;
    return {
      text: plain(intro),
      dates,
      files: this.#files(type, [
        ...(introfiles ?? []),
        ...(introattachments ?? []),
      ]),
    };
  }

  async download(file: MoodleFile): Promise<Buffer | FileRefusal> {
    const { downloadfiles } = await this.#siteInfo();
    if (downloadfiles === 0) throw new Problem("keyNotEnough");
    const url = addressOf(this.#site, file, this.#token);
    try {
      const { status, location, contentType, body } = await this.#turn(() =>
        get(url, DOWNLOAD),
      );
      // The key is in the address: it must not follow a redirect.
      if (location !== null) return "external";
      if (status === 403 || status === 404) throw new Problem("notAllowed");
      if (status !== 200) throw new Problem("httpStatus", `${status}`);
      if (contentType === "application/json") {
        const refusal = fileError.safeParse(parseJson(body));
        if (refusal.success) {
          throw refusalProblem(refusal.data.errorcode, this.#token);
        }
      }
      return body;
    } catch (error) {
      if (error instanceof Problem && error.code === "tooBig") return "tooBig";
      throw await this.#told(error);
    }
  }

  #files(type: string, entries: FileEntry[]): MoodleFile[] {
    return entries.flatMap(({ type: kind, fileurl }) => {
      const file =
        (kind ?? "file") === "file" && fileurl
          ? fileAt(this.#site, type, fileurl)
          : null;
      return file ? [file] : [];
    });
  }

  #siteInfo(): Promise<SiteInfo> {
    this.#info ??= this.#ask(siteInfo, "core_webservice_get_site_info");
    this.#info.catch(() => {
      this.#info = null;
    });
    return this.#info;
  }

  async #call<T>(
    schema: z.ZodType<T>,
    name: ReadFunction,
    parameters: Record<string, number>,
  ): Promise<T> {
    const { functions } = await this.#siteInfo();
    if (!functions.some((offered) => offered.name === name)) {
      throw new Problem("keyNotEnough");
    }
    return this.#ask(schema, name, parameters);
  }

  async #ask<T>(
    schema: z.ZodType<T>,
    name: ReadFunction,
    parameters?: Record<string, number>,
  ): Promise<T> {
    try {
      const answer = await this.#turn(() =>
        callMoodle(this.#site, this.#token, name, parameters),
      );
      const { success, data } = schema.safeParse(answer);
      if (!success) throw new Problem("notMoodle");
      return data;
    } catch (error) {
      throw await this.#told(error);
    }
  }

  /** So that a key Moodle has refused is not tried again. */
  async #told(error: unknown): Promise<unknown> {
    if (error instanceof Problem && error.code === "keyRefused") {
      await this.#connections.forgetKey(this.#token, error);
    }
    return error;
  }

  #turn<T>(run: () => Promise<T>): Promise<T> {
    return this.#pace.turn(run);
  }
}

/** Names come as HTML too: "R&amp;D". */
function line(html: string | null | undefined): string {
  return html ? htmlToLine(parseHtml(html)) : "";
}

function plain(html: string | null | undefined): string {
  return html ? htmlToText(parseHtml(html)) : "";
}

function instant(seconds: number | null | undefined): number | null {
  return seconds ? seconds * 1000 : null;
}

function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString());
  } catch {
    return null;
  }
}
