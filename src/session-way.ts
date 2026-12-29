import type { Connections } from "./connections.ts";
import type {
  Course,
  FileRefusal,
  Item,
  MoodleFile,
  Opened,
  Section,
  Way,
} from "./course-model.ts";
import {
  isNotice,
  numberIn,
  readAssignment,
  readCourse,
  readFolder,
  readPage,
  readProfile,
  readResource,
} from "./course-page.ts";
import { type HtmlNode, parseHtml } from "./html.ts";
import { DOWNLOAD } from "./http.ts";
import { addressOf, fileAt } from "./moodle-file.ts";
import type { Pace } from "./pace.ts";
import { Problem } from "./problem.ts";
import { ask, isForVisitors, type Reply } from "./session.ts";
import type { MoodleSite } from "./site.ts";
import type { Session } from "./vault.ts";

const MAX_REDIRECTS = 3;
const ITEM_PAGE = /^\/mod\/([a-z][a-z0-9_]*)\/view\.php$/;

type Page = { nodes: HtmlNode[] } | { next: URL };

/** Reads the pages that the user would open in a browser. */
export class SessionWay implements Way {
  readonly #site: MoodleSite;
  readonly #signedInAt: number;
  readonly #connections: Connections;
  readonly #pace: Pace;

  constructor(
    site: MoodleSite,
    { signedInAt }: Session,
    connections: Connections,
    pace: Pace,
  ) {
    this.#site = site;
    this.#signedInAt = signedInAt;
    this.#connections = connections;
    this.#pace = pace;
  }

  async courses(): Promise<Course[]> {
    const page = await this.#open("/user/profile.php", { showallcourses: 1 });
    const courses = "nodes" in page && readProfile(page.nodes, this.#site);
    if (!courses) throw new Problem("pageUnknown");
    return courses;
  }

  async content(course: number, section?: number): Promise<Section[]> {
    const page = await this.#open("/course/view.php", {
      id: course,
      ...(section !== undefined && { section }),
    });
    if ("next" in page) return [this.#onlyItem(page.next)];
    const sections = readCourse(page.nodes, this.#site);
    if (sections) return sections;
    throw new Problem(isNotice(page.nodes) ? "notAllowed" : "pageUnknown");
  }

  /** Some courses are a single activity, and lead straight to it. */
  #onlyItem(next: URL): Section {
    const type = ITEM_PAGE.exec(this.#site.pathOf(next))?.[1];
    const id = numberIn(next, "id");
    // Anywhere else, such as the page to enrol: this account cannot enter.
    if (!type || id === null) throw new Problem("notAllowed");
    const item: Item = {
      id,
      type,
      name: "",
      isHidden: false,
      isOpen: true,
      restriction: "",
      text: "",
      dates: [],
      files: null,
    };
    return {
      number: 0,
      name: "",
      summary: "",
      isHidden: false,
      restriction: "",
      parent: null,
      items: [item],
      isLoaded: true,
    };
  }

  async open(_course: number, item: Item): Promise<Opened> {
    const { id, type, text, dates, files } = item;
    if (type === "label") return { text, dates, files: [] };
    // Some folders show their files on the page of the course.
    if (files) return { text: "", dates, files };
    const read = {
      resource: readResource,
      page: readPage,
      folder: readFolder,
      assign: readAssignment,
    }[type];
    if (!read) throw new Problem("unexpected");
    const page = await this.#open(`/mod/${type}/view.php`, { id });
    if ("next" in page) {
      const file = fileAt(this.#site, type, page.next.href);
      if (file) return { text: "", dates: [], files: [file] };
      // Back to the course: the item is not open to this account.
      throw new Problem("notAllowed");
    }
    const opened = read(page.nodes, this.#site);
    if (opened) return opened;
    throw new Problem(isNotice(page.nodes) ? "notAllowed" : "pageUnknown");
  }

  async download(file: MoodleFile): Promise<Buffer | FileRefusal> {
    const url = addressOf(this.#site, file);
    try {
      const { next, body, contentType } = await this.#get(url, DOWNLOAD);
      if (next) return "external";
      if (contentType === "text/html" && isForVisitors(body)) {
        await this.#checkSession();
      }
      return body;
    } catch (error) {
      const { code, detail } = error as Partial<Problem>;
      if (code === "tooBig") return "tooBig";
      if (code === "notAllowed" && detail === "elsewhere") return "external";
      throw error;
    }
  }

  /** Only follows a page that leads to itself. */
  async #open(path: string, parameters: Record<string, number>): Promise<Page> {
    const url = this.#site.page(path);
    for (const [name, value] of Object.entries(parameters)) {
      url.searchParams.set(name, `${value}`);
    }
    for (let hops = 0; hops <= MAX_REDIRECTS; hops += 1) {
      const { next, body } = await this.#get(url);
      if (!next) {
        if (isForVisitors(body)) {
          await this.#checkSession();
          throw new Problem("notAllowed");
        }
        return { nodes: parseHtml(body.toString()) };
      }
      if (next.href !== url.href) return { next };
    }
    throw new Problem("tooManyRedirects");
  }

  async #get(url: URL, options = {}): Promise<Reply> {
    try {
      return await this.#turn(() =>
        this.#connections.withSession(this.#signedInAt, (site, jar) =>
          ask(site, jar, url, options),
        ),
      );
    } catch (error) {
      const { code, detail } = error as Partial<Problem>;
      if (code === "httpStatus" && /^40[34]$/.test(detail ?? "")) {
        throw new Problem("notAllowed");
      }
      if (code !== "sessionExpired") throw error;
      // Or only this page leads elsewhere: Moodle's dashboard tells.
      await this.#checkSession();
      throw new Problem("notAllowed", "elsewhere");
    }
  }

  /** Throws if the session is over. */
  #checkSession(): Promise<void> {
    return this.#turn(() => this.#connections.confirmSession(this.#signedInAt));
  }

  #turn<T>(run: () => Promise<T>): Promise<T> {
    return this.#pace.turn(run);
  }
}
