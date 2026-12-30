import type { MoodleFile } from "./course-model.ts";
import { Problem } from "./problem.ts";
import type { MoodleSite } from "./site.ts";

/** Where teachers' files are. Never what students or forums hold. */
const AREAS: Record<string, string[]> = {
  resource: ["mod_resource/content"],
  folder: ["mod_folder/content"],
  page: ["mod_page/content"],
  assign: ["mod_assign/introattachment", "mod_assign/intro"],
};
/** Moodle keeps at most 255 characters. */
const MAX_NAME = 1000;
const FILE = /^\/(?:webservice\/)?pluginfile\.php(\/.*)?$/;

/**
 * The file behind an address found on a page. Null when it is not one of the
 * files that this type of item gives to read.
 */
export function fileAt(
  site: MoodleSite,
  type: string,
  address: string,
): MoodleFile | null {
  const url = URL.parse(address, `${site.url}/`);
  if (!url || !site.contains(url)) return null;
  const [found, inPath] = FILE.exec(site.pathOf(url)) ?? [];
  if (found === undefined) return null;
  let parts: string[];
  try {
    // Some sites put the path in the query instead.
    parts = inPath
      ? inPath.split("/").map(decodeURIComponent)
      : (url.searchParams.get("file") ?? "").split("/");
  } catch {
    return null;
  }
  const [empty, context = "", component, area, ...rest] = parts;
  if (
    empty !== "" ||
    !/^\d+$/.test(context) ||
    !AREAS[type]?.includes(`${component}/${area}`) ||
    !rest.every(isPlain)
  ) {
    return null;
  }
  // A number comes first in most areas: a version, not a folder.
  const names = /^\d+$/.test(rest[0] ?? "") && rest[1] ? rest.slice(1) : rest;
  if (names.length === 0) return null;
  return {
    name: names.join("/"),
    path: parts.map(encodeURIComponent).join("/"),
    isInQuery: !inPath,
  };
}

/** Whether a part of a path stays one, for servers that decode it again too. */
function isPlain(part: string): boolean {
  return (
    part !== "" &&
    part.length <= MAX_NAME &&
    !/^\.\.?$|[/\\\0]/.test(decodedToTheEnd(part))
  );
}

/** Without any `%2e` left, however many times it was encoded. */
function decodedToTheEnd(text: string): string {
  if (!text.includes("%")) return text;
  const decoded: string[] = [];
  for (const char of text) {
    decoded.push(char);
    // What has just been decoded can end another code: `%25%32%65` is a dot.
    while (decoded.at(-3) === "%") {
      const code = decoded.slice(-2).join("");
      if (!/^[0-9a-f]{2}$/i.test(code)) break;
      decoded.splice(-3, 3, String.fromCharCode(Number.parseInt(code, 16)));
    }
  }
  return decoded.join("");
}

/**
 * Where to ask for it. A key needs another address than a session.
 *
 * The file comes from the program that reads the pages, which a page could
 * have taken control of. So it is checked again here, before any request: its
 * path must still be the one of a teacher's file, once the address is written.
 */
export function addressOf(
  site: MoodleSite,
  { path, isInQuery }: MoodleFile,
  token?: string,
): URL {
  const script = `${token ? "/webservice" : ""}/pluginfile.php`;
  const url = site.page(isInQuery ? script : script + path);
  if (isInQuery) url.searchParams.set("file", decoded(path));
  const isFile = Object.keys(AREAS).some(
    (type) => fileAt(site, type, url.href)?.path === path,
  );
  if (!isFile) throw new Problem("pageUnknown");
  if (token) url.searchParams.set("token", token);
  return url;
}

function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return "";
  }
}

/** A number in the query of an address. */
export function numberIn(url: URL, name: string): number | null {
  const value = url.searchParams.get(name) ?? "";
  return /^\d{1,15}$/.test(value) ? Number(value) : null;
}
