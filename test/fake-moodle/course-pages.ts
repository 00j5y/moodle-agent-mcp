import type { FakeCourse, FakeFile, FakeItem, FakeSection } from "./data.ts";

// Pages of a course, written here from scratch. They only share with the real
// ones what programs can rely on: the shape of addresses, and data attributes.

/** Where Moodle keeps the files of each type of item. */
const AREAS: Record<string, string> = {
  resource: "mod_resource/content/1",
  folder: "mod_folder/content/2",
  page: "mod_page/content/3",
  assign: "mod_assign/introattachment/0",
};

export class CoursePages {
  readonly #site: string;
  /** Some sites put the path of files in the query of their address. */
  readonly #filesInQuery: () => boolean;

  constructor(site: string, filesInQuery: () => boolean) {
    this.#site = site;
    this.#filesInQuery = filesInQuery;
  }

  /** The courses the user is in, on their own profile. */
  profile(courses: FakeCourse[]): string {
    const links = courses.map(
      ({ id, fullName }) =>
        `<li><a href="${this.#site}/user/view.php?id=4&amp;course=${id}&amp;showallcourses=1">${escapeHtml(fullName)}</a></li>`,
    );
    return `<div class="userprofile"><h2>Demo Student</h2>
<a href="mailto:demo@example.org">demo@example.org</a>
<a href="${this.#site}/user/view.php?id=9&amp;course=2">A classmate</a>
<ul>${links.join("\n")}</ul></div>`;
  }

  /** `only` is the section that was asked for, if any. */
  course(course: FakeCourse, only: number | null): string {
    const sections = course.sections.filter(
      ({ parent }) => parent === undefined,
    );
    if (course.shows === "one section" && only !== null) {
      const asked = sections.find(({ number }) => number === only);
      return `<ul data-for="course_sectionlist"></ul><div><ul>${
        asked ? this.#section(course, asked) : ""
      }</ul></div>`;
    }
    const list = sections.map((section) =>
      this.#section(
        course,
        section,
        course.shows === "one section" && section.number > 0,
      ),
    );
    return `<ul data-for="course_sectionlist">${list.join("\n")}</ul>`;
  }

  #section(
    course: FakeCourse,
    section: FakeSection,
    isSummary = false,
  ): string {
    const { number, name, summary = "", restriction, items } = section;
    const inside = course.sections
      .filter(({ parent }) => parent === number)
      .map((inner) => `<ul>${this.#section(course, inner)}</ul>`);
    const list = isSummary
      ? ""
      : `<ul>${items.map((item) => this.#item(item)).join("\n")}</ul>${inside.join("")}`;
    return `<li id="section-${number}" class="${isSummary ? "section-summary" : ""}" data-for="section" data-number="${number}">
<h3 class="sectionname">${escapeHtml(name)}</h3>${reason(restriction)}
<div class="summarytext">${summary}</div>${list}</li>`;
  }

  #item(item: FakeItem): string {
    const { id, type, name, html = "", restriction, isHidden } = item;
    const title = `<span class="instancename">${escapeHtml(name)}<span class="accesshide"> ${type}</span></span>`;
    const content =
      type === "label"
        ? `<div class="activity-altcontent">${html}</div>`
        : restriction !== undefined
          ? title
          : `<a href="${this.#pageOf(item)}">${title}</a>`;
    return `<li id="module-${id}" class="activity modtype_${type}" data-for="cmitem">
<div class="${isHidden ? "hiddenactivity" : ""}" data-activityname="${escapeHtml(name)}">${content}${reason(restriction)}</div></li>`;
  }

  #pageOf({ type, id }: FakeItem): string {
    return `${this.#site}/mod/${type}/view.php?id=${id}`;
  }

  /** The page of an item. A document has none: it leads to its file. */
  item(item: FakeItem): string {
    const { type, html = "", dates = [], files = [] } = item;
    const links = files.map((file) => {
      const address = new URL(this.fileAddress(item, file));
      address.searchParams.set("forcedownload", "1");
      return `<li><a href="${escapeHtml(address.href)}">${escapeHtml(file.name)}</a></li>`;
    });
    const lines = dates.map(
      ({ label, at }) =>
        `<div><strong>${escapeHtml(label)}</strong> ${at.toUTCString()}</div>`,
    );
    switch (type) {
      case "page":
        return main(`<div class="generalbox">${html}</div>`);
      case "folder":
        return main(
          `<div class="generalbox foldertree"><ul>${links.join("")}</ul></div>`,
        );
      case "assign":
        // The instructions come before the main content, which is private.
        return `<div data-region="activity-dates">${lines.join("")}</div>
<div class="activity-description" id="intro">${html}<ul>${links.join("")}</ul></div>
${main(`<table><tr><th>Grade</th><td>PRIVATE 14/20</td></tr>
<tr><th>Feedback</th><td>PRIVATE well done</td></tr>
<tr><td><a href="${this.#site}/pluginfile.php/${item.id}/assignsubmission_file/submission_files/7/PRIVATE.pdf">PRIVATE.pdf</a></td></tr></table>
<a href="${this.#pageOf(item)}&amp;action=editsubmission">Edit submission</a>`)}`;
      default:
        return main(html);
    }
  }

  fileAddress(item: FakeItem, file: FakeFile, script = "/pluginfile.php") {
    const path = `/${item.id}/${AREAS[item.type]}/${file.name}`;
    return this.#filesInQuery()
      ? `${this.#site}${script}?file=${encodeURIComponent(path)}`
      : `${this.#site}${script}${path.split("/").map(encodeURIComponent).join("/")}`;
  }
}

/** Says no, on a page that looks like any other. */
export function notice(text: string): string {
  return main(`<div id="notice">${text}</div>`);
}

function main(content: string): string {
  return `<div role="main">${content}</div>`;
}

function reason(restriction: string | undefined): string {
  return restriction === undefined
    ? ""
    : `<div data-region="availabilityinfo">${restriction}</div>`;
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
