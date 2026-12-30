import type {
  Course,
  Item,
  ItemDate,
  MoodleFile,
  Opened,
  Section,
} from "./course-model.ts";
import { htmlToLine, htmlToText, parseHtml } from "./html.ts";
import type {
  AssignmentEntry,
  CourseEntry,
  FileEntry,
  ModuleEntry,
  SectionEntry,
} from "./key-way.ts";
import { fileAt } from "./moodle-file.ts";
import type { MoodleSite } from "./site.ts";

// What Moodle's functions answer, once `key-way.ts` has checked its shape.

export function coursesFrom(found: CourseEntry[]): Course[] {
  return found.map((course) => ({
    id: course.id,
    name: line(course.displayname || course.fullname),
    shortName: line(course.shortname),
    isHidden: course.visible === 0,
    start: instant(course.startdate),
    end: instant(course.enddate),
  }));
}

export function sectionsFrom(
  found: SectionEntry[],
  site: MoodleSite,
): Section[] {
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
        .map((item) => itemFrom(item, site)),
      isLoaded: true,
    };
  });
}

function itemFrom(found: ModuleEntry, site: MoodleSite): Item {
  const { id, modname: type, contents } = found;
  const files =
    contents &&
    filesFrom(site, type, contents).slice(
      0,
      type === "resource" ? 1 : undefined,
    );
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

export function instructionsFrom(
  { intro, introfiles, introattachments }: AssignmentEntry,
  site: MoodleSite,
): Opened {
  return {
    text: plain(intro),
    dates: [],
    files: filesFrom(site, "assign", [
      ...(introfiles ?? []),
      ...(introattachments ?? []),
    ]),
  };
}

function filesFrom(
  site: MoodleSite,
  type: string,
  entries: FileEntry[],
): MoodleFile[] {
  return entries.flatMap(({ type: kind, fileurl }) => {
    const file =
      (kind ?? "file") === "file" && fileurl
        ? fileAt(site, type, fileurl)
        : null;
    return file ? [file] : [];
  });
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
