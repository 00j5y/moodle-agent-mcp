import { type CoursePages, escapeHtml } from "./course-pages.ts";
import type { FakeCourse, FakeItem } from "./data.ts";

/** What Moodle answers to those who ask with a key. Names come as HTML. */
export class WebService {
  readonly #pages: CoursePages;
  readonly #user: { userid: number; username: string };
  /** What the service of this key gives. Moodle refuses the others. */
  functions = [
    "core_webservice_get_site_info",
    "core_enrol_get_users_courses",
    "core_course_get_contents",
    "mod_assign_get_assignments",
  ];
  /** Whether the service of this key gives files too. */
  givesFiles = true;

  constructor(pages: CoursePages, user: { userid: number; username: string }) {
    this.#pages = pages;
    this.#user = user;
  }

  answer(courses: FakeCourse[], params: URLSearchParams): unknown {
    const name = params.get("wsfunction") ?? "";
    if (!this.functions.includes(name)) return refusal("accessexception");
    const mine = courses.filter(({ access }) => access === undefined);
    switch (name) {
      case "core_webservice_get_site_info":
        return {
          ...this.#user,
          sitename: "Fake Moodle",
          downloadfiles: this.givesFiles ? 1 : 0,
          functions: this.functions.map((name) => ({ name, version: "1" })),
        };
      case "core_enrol_get_users_courses":
        if (params.get("userid") !== `${this.#user.userid}`) return [];
        return mine.map(({ id, fullName, shortName, start, end }) => ({
          id,
          shortname: escapeHtml(shortName),
          fullname: escapeHtml(fullName),
          displayname: escapeHtml(fullName),
          visible: 1,
          startdate: seconds(start),
          enddate: seconds(end),
        }));
      case "core_course_get_contents": {
        const id = params.get("courseid");
        const course = mine.find((course) => `${course.id}` === id);
        return course ? this.#contents(course) : refusal("requireloginerror");
      }
      default: {
        const id = params.get("courseids[0]");
        const course = mine.find((course) => `${course.id}` === id);
        const items = (course?.sections ?? []).flatMap(({ items }) => items);
        const assignments = items
          .filter(({ type }) => type === "assign")
          .map((item) => ({
            cmid: item.id,
            intro: item.html ?? "",
            introattachments: this.#files(item),
          }));
        return { courses: course ? [{ id, assignments }] : [], warnings: [] };
      }
    }
  }

  #contents({ sections }: FakeCourse) {
    return sections.map((section) => {
      const { number, name, summary = "", restriction, parent } = section;
      const inside = sections
        .filter((other) => other.parent === number)
        .map((other) => ({
          id: 900 + other.number,
          instance: 500 + other.number,
          modname: "subsection",
          name: escapeHtml(other.name),
        }));
      return {
        id: 700 + number,
        section: number,
        name: escapeHtml(name),
        summary,
        visible: 1,
        uservisible: restriction === undefined,
        ...(restriction !== undefined && { availabilityinfo: restriction }),
        component: parent === undefined ? null : "mod_subsection",
        itemid: parent === undefined ? null : 500 + number,
        modules: [
          ...section.items.map((item) => this.#module(item)),
          ...inside,
        ],
      };
    });
  }

  #module(item: FakeItem) {
    const { id, type, name, html, restriction, isHidden, dates } = item;
    const isOpen = restriction === undefined;
    const contents = this.#files(item);
    if (type === "page") {
      contents.push({
        type: "file",
        filename: "index.html",
        fileurl: this.#pages.fileAddress(
          item,
          { name: "index.html", type: "", body: "" },
          "/webservice/pluginfile.php",
        ),
      });
    }
    return {
      id,
      instance: 100 + id,
      modname: type,
      name: escapeHtml(name),
      visible: isHidden ? 0 : 1,
      uservisible: isOpen,
      ...(!isOpen && { availabilityinfo: restriction }),
      ...(type === "label" && { description: html }),
      dates: (dates ?? []).map(({ label, at }) => ({
        label,
        timestamp: seconds(at),
      })),
      ...(isOpen && type !== "assign" && { contents }),
    };
  }

  #files(item: FakeItem) {
    return (item.files ?? []).map((file) => ({
      type: "file",
      filename: file.name.split("/").at(-1),
      fileurl: this.#pages.fileAddress(
        item,
        file,
        "/webservice/pluginfile.php",
      ),
    }));
  }
}

export function refusal(errorcode: string) {
  // Its message can name the user, as here.
  const message = "Refused for demo";
  return { exception: "moodle_exception", errorcode, message };
}

function seconds(date: Date | undefined): number {
  return date ? date.getTime() / 1000 : 0;
}
