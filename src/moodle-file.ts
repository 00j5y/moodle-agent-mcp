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
  const isPlain = rest.every((part) => part && !/^\.\.?$|[/\\\0]/.test(part));
  if (
    empty !== "" ||
    !/^\d+$/.test(context) ||
    !AREAS[type]?.includes(`${component}/${area}`) ||
    !isPlain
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
