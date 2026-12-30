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
import { DOWNLOAD } from "./http.ts";
import { addressOf, filesAt, numberIn } from "./moodle-file.ts";
import type { Pace } from "./pace.ts";
import { readMoodle } from "./page-reader.ts";
import { Problem } from "./problem.ts";
import { ask, isForVisitors, OWN_PAGE, type Reply } from "./session.ts";
import type { MoodleSite } from "./site.ts";
import type { Session } from "./vault.ts";

const MAX_REDIRECTS = 3;
const KINDS = ["resource", "page", "folder", "assign"] as const;
const ITEM_PAGE = /^\/mod\/([a-z][a-z0-9_]*)\/view\.php$/;

type Page = { html: string } | { next: URL };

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
    if ("next" in page) throw new Problem("pageUnknown");
    return readMoodle("profile", this.#site, page.html);
  }

  async content(course: number, section?: number): Promise<Section[]> {
    const page = await this.#open("/course/view.php", {
      id: course,
      ...(section !== undefined && { section }),
    });
    if ("next" in page) return [this.#onlyItem(page.next)];
    return readMoodle("course", this.#site, page.html);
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
      hasRefusedFile: false,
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
    const { id, type, text, dates, files, hasRefusedFile } = item;
    if (type === "label") return { text, dates, files: [], hasRefusedFile };
    // Some folders show their files on the page of the course.
    if (files) return { text: "", dates, files, hasRefusedFile };
    const kind = KINDS.find((kind) => kind === type);
    if (!kind) throw new Problem("unexpected");
    const page = await this.#open(`/mod/${type}/view.php`, { id });
    if ("next" in page) {
      const found = filesAt(this.#site, type, [page.next.href]);
      if (found.files.length > 0 || found.hasRefusedFile) {
        return { text: "", dates: [], ...found };
      }
      // Back to the course: the item is not open to this account.
      throw new Problem("notAllowed");
    }
    return readMoodle(kind, this.#site, page.html);
  }

  async download(file: MoodleFile): Promise<Buffer | FileRefusal> {
    const url = addressOf(this.#site, file);
    try {
      const { next, body, contentType } = await this.#get(url, DOWNLOAD);
      if (next) return "redirected";
      if (contentType === "text/html" && isForVisitors(body)) {
        await this.#checkSession();
      }
      return body;
    } catch (error) {
      const { code, detail } = error as Partial<Problem>;
      if (code === "tooBig") return "tooBig";
      if (code === "notAllowed" && detail === "external") return detail;
      if (code === "notAllowed" && detail === "redirected") return detail;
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
        return { html: `${body}` };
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
      const isHere = detail === OWN_PAGE;
      throw new Problem("notAllowed", isHere ? "redirected" : "external");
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
